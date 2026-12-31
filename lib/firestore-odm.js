'use strict';
/**
 * firestore-odm.js
 * ------------------------------------------------------------
 * Lapisan kecil dengan API gaya model (Schema, model, find, findOne,
 * findOneAndUpdate, updateOne, aggregate, populate, save, dll) di atas
 * Google Cloud Firestore (firebase-admin).
 *
 * Tujuannya: server.js & lib/ipguard.js tetap memakai pola `Model.find(...)`
 * seperti sebelumnya, hanya saja datanya disimpan di Firestore.
 *
 * Catatan desain
 *  - Satu collection per model (users, transactions, apikeys, settings, stats, blockedips).
 *  - _id disimpan sebagai ID dokumen (string). ObjectId digantikan string hex 24 karakter.
 *  - Filter yang berupa kesamaan sederhana (field == nilai) dikirim ke Firestore;
 *    sisanya ($gte, $in, $or, $regex, ...) dievaluasi di memori.
 *  - Semua operasi tulis per-collection diserialkan (mutex) sehingga
 *    findOneAndUpdate + $inc aman dari race condition dalam satu proses Node.
 *  - Hasil aggregate/countDocuments di-cache singkat dan otomatis dibuang
 *    setiap ada penulisan ke collection yang sama (hemat biaya read Firestore).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ======================================================================
// Koneksi Firestore
// ======================================================================
let db = null;
let FieldValue = null;

function loadCredentials() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (inline && inline.trim()) return JSON.parse(inline);
  const file = process.env.FIREBASE_SERVICE_ACCOUNT || path.join(__dirname, '..', 'firebase-service-account.json');
  if (!fs.existsSync(file)) {
    throw new Error(`File kredensial Firebase tidak ditemukan: ${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function initDb() {
  if (db) return db;
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(loadCredentials()) });
  }
  db = admin.firestore();
  try { db.settings({ ignoreUndefinedProperties: true }); } catch (_) { /* sudah dikonfigurasi */ }
  FieldValue = admin.firestore.FieldValue;
  return db;
}

function friendlyConnectError(e) {
  const msg = String((e && e.message) || e);
  if (e && (e.code === 5 || /NOT_FOUND/.test(msg))) {
    return new Error('Database Firestore belum dibuat. Buka Firebase Console > Build > Firestore Database > Create database (mode Native). Detail: ' + msg);
  }
  if (e && (e.code === 7 || /PERMISSION_DENIED|has not been used|disabled/i.test(msg))) {
    return new Error('Akses ke Firestore ditolak. Pastikan Cloud Firestore API aktif dan service account punya role "Cloud Datastore User" / "Firebase Admin". Detail: ' + msg);
  }
  return e;
}

const connection = { readyState: 0 };

async function connect() {
  initDb();
  try {
    await db.collection('_meta').doc('ping').get();
  } catch (e) {
    connection.readyState = 0;
    throw friendlyConnectError(e);
  }
  connection.readyState = 1;
  return odm;
}

// ======================================================================
// Util
// ======================================================================
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof RegExp);

function clone(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (isPlain(v)) {
    const o = {};
    for (const k of Object.keys(v)) if (v[k] !== undefined) o[k] = clone(v[k]);
    return o;
  }
  return v;
}

function fromFs(v) {
  if (v === null || v === undefined) return v;
  if (typeof v.toDate === 'function') return v.toDate();
  if (Array.isArray(v)) return v.map(fromFs);
  if (typeof v === 'object' && !(v instanceof Date)) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = fromFs(v[k]);
    return o;
  }
  return v;
}

const getPath = (obj, p) => {
  if (obj == null) return undefined;
  if (!p.includes('.')) return obj[p];
  let cur = obj;
  for (const part of p.split('.')) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
};

function setPath(obj, p, val) {
  const parts = p.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlain(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = val;
}

function unsetPath(obj, p) {
  const parts = p.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlain(cur[parts[i]])) return;
    cur = cur[parts[i]];
  }
  delete cur[parts[parts.length - 1]];
}

const newObjectId = () => crypto.randomBytes(12).toString('hex');
const validId = (id) => typeof id === 'string' && id.length > 0 && !id.includes('/') && id !== '.' && id !== '..';
const keyOf = (v) => (v instanceof Date ? 'd:' + v.getTime() : JSON.stringify(v === undefined ? null : v));

// ======================================================================
// Schema
// ======================================================================
function ObjectIdType() {}
function MixedType() {}

function kindOf(t) {
  if (t === String) return 'string';
  if (t === Number) return 'number';
  if (t === Boolean) return 'boolean';
  if (t === Date) return 'date';
  if (t === ObjectIdType) return 'objectid';
  return 'mixed';
}

function parseSpec(def) {
  if (typeof def === 'function' || Array.isArray(def)) def = { type: def };
  if (isPlain(def) && !('type' in def)) return { nested: parsePaths(def) };
  const spec = {
    required: !!def.required,
    unique: !!def.unique,
    lowercase: !!def.lowercase,
    trim: !!def.trim,
    enum: Array.isArray(def.enum) ? def.enum : null,
    validate: def.validate || null,
    maxlength: def.maxlength,
    ref: def.ref || null,
    hasDefault: 'default' in def,
    default: def.default
  };
  const t = def.type;
  if (Array.isArray(t)) {
    spec.kind = 'array';
    spec.item = t[0] === undefined ? { kind: 'mixed' } : parseSpec(t[0]);
  } else {
    spec.kind = kindOf(t);
  }
  return spec;
}

function parsePaths(def) {
  const paths = {};
  for (const [k, v] of Object.entries(def)) paths[k] = parseSpec(v);
  return paths;
}

class Schema {
  constructor(def) {
    this.paths = parsePaths(def || {});
    if (!this.paths._id) {
      this.paths._id = { kind: 'objectid', hasDefault: true, default: newObjectId };
    }
  }
}
Schema.Types = { ObjectId: ObjectIdType, Mixed: MixedType, String, Number, Boolean, Date };

// ======================================================================
// Error
// ======================================================================
class ValidationError extends Error {
  constructor(modelName, errors) {
    super(`${modelName} validation failed: ` + Object.values(errors).map((e) => `${e.path}: ${e.message}`).join(', '));
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

function castError(p, type, value) {
  const e = new Error(`Cast to ${type} failed for value "${String(value)}" at path "${p}"`);
  e.name = 'CastError';
  e.path = p;
  e.value = value;
  return e;
}

function dupError(M, field, value) {
  const e = new Error(`Duplicate key error collection: ${M.collName} index: ${field}_1 dup key: { ${field}: ${JSON.stringify(value)} }`);
  e.name = 'DuplicateKeyError';
  e.code = 11000;
  e.keyPattern = { [field]: 1 };
  e.keyValue = { [field]: value };
  return e;
}

// ======================================================================
// Default, cast, validasi
// ======================================================================
function applyDefaults(paths, obj) {
  for (const [k, spec] of Object.entries(paths)) {
    if (spec.nested) {
      if (isPlain(obj[k])) applyDefaults(spec.nested, obj[k]);
      continue;
    }
    if (obj[k] === undefined) {
      if (spec.hasDefault) {
        const d = typeof spec.default === 'function' ? spec.default() : clone(spec.default);
        if (d !== undefined) obj[k] = d;
      } else if (spec.kind === 'array') {
        obj[k] = [];
      }
    }
    if (spec.kind === 'array' && Array.isArray(obj[k]) && spec.item && spec.item.nested) {
      for (const el of obj[k]) if (isPlain(el)) applyDefaults(spec.item.nested, el);
    }
  }
}

function castValue(spec, v, p) {
  if (v === null || v === undefined) return v;
  if (spec.nested) {
    if (!isPlain(v)) return v;
    const o = {};
    for (const k of Object.keys(v)) {
      if (v[k] === undefined) continue;
      o[k] = spec.nested[k] ? castValue(spec.nested[k], v[k], p + '.' + k) : v[k];
    }
    return o;
  }
  switch (spec.kind) {
    case 'string': {
      let s = typeof v === 'string' ? v : String(v);
      if (spec.trim) s = s.trim();
      if (spec.lowercase) s = s.toLowerCase();
      return s;
    }
    case 'number': {
      if (typeof v === 'number') return v;
      if (typeof v === 'string' && v.trim() === '') return null;
      const n = Number(v);
      if (Number.isNaN(n)) throw castError(p, 'Number', v);
      return n;
    }
    case 'boolean': {
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 1 || v === '1' || v === 'yes') return true;
      if (v === 'false' || v === 0 || v === '0' || v === 'no') return false;
      throw castError(p, 'boolean', v);
    }
    case 'date': {
      const d = v instanceof Date ? v : new Date(v);
      if (Number.isNaN(d.getTime())) throw castError(p, 'date', v);
      return d;
    }
    case 'objectid':
      return isPlain(v) && v._id !== undefined ? String(v._id) : String(v);
    case 'array': {
      const arr = Array.isArray(v) ? v : [v];
      return spec.item ? arr.map((x, i) => castValue(spec.item, x, `${p}.${i}`)) : arr;
    }
    default:
      return v;
  }
}

/** cast semua field + buang field yang tidak ada di schema (mode strict) */
function castDoc(paths, obj) {
  const out = {};
  for (const k of Object.keys(obj)) {
    if (obj[k] === undefined) continue;
    if (!paths[k]) continue;
    out[k] = castValue(paths[k], obj[k], k);
  }
  return out;
}

function validatePaths(paths, obj, only, prefix) {
  prefix = prefix || '';
  const errors = {};
  for (const [k, spec] of Object.entries(paths)) {
    if (only && !only.has(k)) continue;
    const v = obj[k];
    const p = prefix + k;
    if (spec.nested) {
      if (isPlain(v)) Object.assign(errors, validatePaths(spec.nested, v, null, p + '.'));
      continue;
    }
    if (spec.required && (v === undefined || v === null || (spec.kind === 'string' && v === ''))) {
      errors[p] = { path: p, kind: 'required', value: v, message: `Path \`${p}\` is required.` };
      continue;
    }
    if (v === undefined || v === null) continue;
    if (spec.enum && !spec.enum.includes(v)) {
      errors[p] = { path: p, kind: 'enum', value: v, message: `\`${v}\` is not a valid enum value for path \`${p}\`.` };
    }
    if (spec.maxlength !== undefined && spec.maxlength !== null) {
      const n = Array.isArray(spec.maxlength) ? spec.maxlength[0] : spec.maxlength;
      const msg = Array.isArray(spec.maxlength) ? spec.maxlength[1] : null;
      if (typeof v === 'string' && v.length > n) {
        errors[p] = { path: p, kind: 'maxlength', value: v, message: msg || `Path \`${p}\` (\`${v}\`) is longer than the maximum allowed length (${n}).` };
      }
    }
    if (spec.validate) {
      const val = typeof spec.validate === 'function' ? { validator: spec.validate } : spec.validate;
      let ok = true;
      try { ok = val.validator(v); } catch (_) { ok = false; }
      if (ok === false) {
        errors[p] = { path: p, kind: 'user defined', value: v, message: val.message || `Validator failed for path \`${p}\` with value \`${v}\`` };
      }
    }
    if (spec.kind === 'array' && spec.item && spec.item.nested && Array.isArray(v)) {
      v.forEach((el, i) => {
        if (isPlain(el)) Object.assign(errors, validatePaths(spec.item.nested, el, null, `${p}.${i}.`));
      });
    }
  }
  return errors;
}

// ======================================================================
// Pencocokan filter (subset operator query)
// ======================================================================
const isOpObject = (c) => isPlain(c) && Object.keys(c).length > 0 && Object.keys(c).every((x) => x[0] === '$');

function eq(a, b) {
  if (b === null || b === undefined) return a === null || a === undefined;
  if (Array.isArray(a) && !Array.isArray(b)) return a.some((x) => eq(x, b));
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (isPlain(a) || Array.isArray(a)) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function cmpOp(op, a, b) {
  if (Array.isArray(a)) return a.some((x) => cmpOp(op, x, b));
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  if (x === undefined || x === null || y === undefined || y === null) return false;
  if (typeof x !== typeof y) return false;
  switch (op) {
    case '$gt': return x > y;
    case '$gte': return x >= y;
    case '$lt': return x < y;
    case '$lte': return x <= y;
    default: return false;
  }
}

function testRegex(val, re) {
  if (Array.isArray(val)) return val.some((x) => testRegex(x, re));
  if (typeof val !== 'string') return false;
  re.lastIndex = 0;
  return re.test(val);
}

function matchField(val, cond) {
  if (cond instanceof RegExp) return testRegex(val, cond);
  if (isOpObject(cond)) {
    for (const [op, arg] of Object.entries(cond)) {
      switch (op) {
        case '$eq': if (!eq(val, arg)) return false; break;
        case '$ne': if (eq(val, arg)) return false; break;
        case '$gt': case '$gte': case '$lt': case '$lte':
          if (!cmpOp(op, val, arg)) return false; break;
        case '$in':
          if (!arg.some((a) => (a instanceof RegExp ? testRegex(val, a) : eq(val, a)))) return false; break;
        case '$nin':
          if (arg.some((a) => (a instanceof RegExp ? testRegex(val, a) : eq(val, a)))) return false; break;
        case '$exists':
          if ((val !== undefined) !== !!arg) return false; break;
        case '$regex': {
          const re = arg instanceof RegExp ? arg : new RegExp(arg, cond.$options || '');
          if (!testRegex(val, re)) return false;
          break;
        }
        case '$options': break;
        case '$not': if (matchField(val, arg)) return false; break;
        default: throw new Error('Operator filter belum didukung: ' + op);
      }
    }
    return true;
  }
  return eq(val, cond);
}

function matches(doc, filter) {
  for (const [k, cond] of Object.entries(filter || {})) {
    if (k === '$or') { if (!cond.some((f) => matches(doc, f))) return false; continue; }
    if (k === '$and') { if (!cond.every((f) => matches(doc, f))) return false; continue; }
    if (k === '$nor') { if (cond.some((f) => matches(doc, f))) return false; continue; }
    if (!matchField(getPath(doc, k), cond)) return false;
  }
  return true;
}

function castCond(spec, c) {
  const one = (x) => {
    if (x === null || x === undefined || x instanceof RegExp) return x;
    try { return castValue(spec, x, ''); } catch (_) { return x; }
  };
  if (c instanceof RegExp) return c;
  if (isOpObject(c)) {
    const o = {};
    for (const [op, a] of Object.entries(c)) {
      if (op === '$regex' || op === '$options' || op === '$exists' || op === '$not') o[op] = a;
      else if (op === '$in' || op === '$nin') o[op] = (Array.isArray(a) ? a : [a]).map(one);
      else o[op] = one(a);
    }
    return o;
  }
  return one(c);
}

function castFilter(paths, filter) {
  const out = {};
  for (const [k, v] of Object.entries(filter || {})) {
    if (k === '$or' || k === '$and' || k === '$nor') { out[k] = v.map((f) => castFilter(paths, f)); continue; }
    const spec = paths[k.split('.')[0]];
    if (!spec || k.includes('.') || spec.nested || spec.kind === 'array') { out[k] = v; continue; }
    out[k] = castCond(spec, v);
  }
  return out;
}

function planFilter(filter) {
  const pushed = [];
  let residual = false;
  for (const [k, v] of Object.entries(filter || {})) {
    if (k === '_id') { residual = true; continue; }
    if (!k.startsWith('$') && !k.includes('.') && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      pushed.push([k, v]);
    } else {
      residual = true;
    }
  }
  return { pushed, residual };
}

// ======================================================================
// Sort, select
// ======================================================================
function comparable(v) {
  if (v instanceof Date) return v.getTime();
  return v;
}

function sortSpec(s) {
  if (!s) return null;
  if (typeof s === 'string') {
    return s.split(/\s+/).filter(Boolean).map((t) => (t[0] === '-' ? [t.slice(1), -1] : [t.replace(/^\+/, ''), 1]));
  }
  if (Array.isArray(s)) return s.map(([k, d]) => [k, d === 'desc' || d === -1 ? -1 : 1]);
  return Object.entries(s).map(([k, d]) => [k, d === 'desc' || d === -1 ? -1 : 1]);
}

function applySort(docs, s) {
  const spec = sortSpec(s);
  if (!spec || !spec.length) return docs;
  return docs.slice().sort((a, b) => {
    for (const [k, dir] of spec) {
      const x = comparable(getPath(a, k));
      const y = comparable(getPath(b, k));
      if (x === y) continue;
      const xn = x === undefined || x === null;
      const yn = y === undefined || y === null;
      if (xn && yn) continue;
      if (xn) return -1 * dir;
      if (yn) return 1 * dir;
      if (x < y) return -1 * dir;
      if (x > y) return 1 * dir;
    }
    return 0;
  });
}

function parseSelect(s) {
  if (!s) return null;
  const include = new Set();
  const exclude = new Set();
  if (typeof s === 'string') {
    for (const t of s.split(/\s+/).filter(Boolean)) {
      if (t[0] === '-') exclude.add(t.slice(1)); else include.add(t.replace(/^\+/, ''));
    }
  } else {
    for (const [k, v] of Object.entries(s)) (v ? include : exclude).add(k);
  }
  return { include, exclude };
}

function project(raw, sel) {
  if (!sel) return raw;
  const out = {};
  if (sel.include.size) {
    if (!sel.exclude.has('_id')) out._id = raw._id;
    for (const k of sel.include) if (raw[k] !== undefined) out[k] = raw[k];
    return out;
  }
  for (const k of Object.keys(raw)) if (!sel.exclude.has(k)) out[k] = raw[k];
  return out;
}

// ======================================================================
// Ekspresi aggregate
// ======================================================================
function ev(e, d) {
  if (typeof e === 'string' && e[0] === '$') return getPath(d, e.slice(1));
  if (Array.isArray(e)) return e.map((x) => ev(x, d));
  if (isPlain(e)) {
    const keys = Object.keys(e);
    if (keys.length === 1 && keys[0][0] === '$') {
      const op = keys[0];
      const a = e[op];
      const args = Array.isArray(a) ? a.map((x) => ev(x, d)) : [ev(a, d)];
      const num = (x) => (x instanceof Date ? x.getTime() : Number(x));
      switch (op) {
        case '$literal': return a;
        case '$floor': return args[0] == null ? null : Math.floor(num(args[0]));
        case '$ceil': return args[0] == null ? null : Math.ceil(num(args[0]));
        case '$abs': return args[0] == null ? null : Math.abs(num(args[0]));
        case '$divide': return args[0] == null || args[1] == null ? null : num(args[0]) / num(args[1]);
        case '$multiply': return args.reduce((s, x) => s * num(x), 1);
        case '$add': return args.reduce((s, x) => s + num(x), 0);
        case '$subtract': return num(args[0]) - num(args[1]);
        case '$toLong': case '$toInt': case '$toDouble': case '$toDecimal':
          return args[0] == null ? null : num(args[0]);
        case '$toString': return args[0] == null ? null : String(args[0]);
        case '$concat': return args.some((x) => x == null) ? null : args.map(String).join('');
        case '$strLenCP': return args[0] == null ? 0 : String(args[0]).length;
        case '$substrCP': case '$substr': {
          if (args[0] == null) return '';
          const s = String(args[0]);
          const start = Number(args[1]);
          const len = Number(args[2]);
          return s.substr(start, len);
        }
        case '$toLower': return args[0] == null ? '' : String(args[0]).toLowerCase();
        case '$toUpper': return args[0] == null ? '' : String(args[0]).toUpperCase();
        case '$ifNull': return args[0] != null ? args[0] : args[1];
        default: throw new Error('Operator aggregate belum didukung: ' + op);
      }
    }
    const o = {};
    for (const k of keys) o[k] = ev(e[k], d);
    return o;
  }
  return e;
}

function runPipeline(docs, stages, paths) {
  let cur = docs;
  for (const stage of stages) {
    const op = Object.keys(stage)[0];
    const arg = stage[op];
    switch (op) {
      case '$match': {
        const f = castFilter(paths, arg);
        cur = cur.filter((d) => matches(d, f));
        break;
      }
      case '$sort': cur = applySort(cur, arg); break;
      case '$limit': cur = cur.slice(0, arg); break;
      case '$skip': cur = cur.slice(arg); break;
      case '$count': cur = [{ [arg]: cur.length }]; break;
      case '$addFields': case '$set':
        cur = cur.map((d) => { const c = clone(d); for (const [k, ex] of Object.entries(arg)) setPath(c, k, ev(ex, d)); return c; });
        break;
      case '$project': {
        cur = cur.map((d) => {
          const out = {};
          const incl = Object.entries(arg).filter(([k, v]) => k !== '_id' && v && v !== 0);
          if (arg._id !== 0 && arg._id !== false) out._id = d._id;
          if (incl.length) {
            for (const [k, v] of incl) out[k] = v === 1 || v === true ? getPath(d, k) : ev(v, d);
            return out;
          }
          const c = clone(d);
          for (const [k, v] of Object.entries(arg)) if (v === 0 || v === false) delete c[k];
          return c;
        });
        break;
      }
      case '$group': {
        const groups = new Map();
        for (const d of cur) {
          const idv = ev(arg._id === undefined ? null : arg._id, d);
          const key = keyOf(idv);
          let g = groups.get(key);
          if (!g) { g = { out: { _id: idv }, tmp: {} }; groups.set(key, g); }
          for (const [name, accSpec] of Object.entries(arg)) {
            if (name === '_id') continue;
            const accOp = Object.keys(accSpec)[0];
            const val = ev(accSpec[accOp], d);
            switch (accOp) {
              case '$sum': g.out[name] = (g.out[name] || 0) + (typeof val === 'number' ? val : 0); break;
              case '$avg': {
                const t = g.tmp[name] || (g.tmp[name] = { s: 0, n: 0 });
                if (typeof val === 'number') { t.s += val; t.n++; }
                g.out[name] = t.n ? t.s / t.n : null;
                break;
              }
              case '$min': if (val != null && (g.out[name] === undefined || comparable(val) < comparable(g.out[name]))) g.out[name] = val; break;
              case '$max': if (val != null && (g.out[name] === undefined || comparable(val) > comparable(g.out[name]))) g.out[name] = val; break;
              case '$first': if (!(name in g.out)) g.out[name] = val; break;
              case '$last': g.out[name] = val; break;
              case '$push': (g.out[name] || (g.out[name] = [])).push(val); break;
              case '$addToSet': { const a = g.out[name] || (g.out[name] = []); if (!a.some((x) => keyOf(x) === keyOf(val))) a.push(val); break; }
              default: throw new Error('Accumulator belum didukung: ' + accOp);
            }
          }
        }
        cur = [...groups.values()].map((g) => g.out);
        break;
      }
      default:
        throw new Error('Stage aggregate belum didukung: ' + op);
    }
  }
  return cur;
}

// ======================================================================
// Query (thenable)
// ======================================================================
class Query {
  constructor(model, runner) {
    this.model = model;
    this._runner = runner;
    this._lean = false;
  }
  sort(s) { this._sort = s; return this; }
  limit(n) { this._limit = n; return this; }
  skip(n) { this._skip = n; return this; }
  select(s) { this._select = s; return this; }
  lean(v) { this._lean = v !== false; return this; }
  populate(p, sel) { (this._populate || (this._populate = [])).push({ path: p, select: sel }); return this; }
  distinct(f) { this._distinct = f; return this; }
  session() { return this; }
  maxTimeMS() { return this; }
  exec() {
    if (!this._p) this._p = Promise.resolve().then(() => this._runner(this));
    return this._p;
  }
  then(a, b) { return this.exec().then(a, b); }
  catch(b) { return this.exec().catch(b); }
  finally(f) { return this.exec().finally(f); }
}

// ======================================================================
// Model
// ======================================================================
const registry = {};

function pluralName(name) {
  const n = name.toLowerCase();
  return n.endsWith('s') ? n : n + 's';
}

function model(name, schema) {
  if (registry[name]) return registry[name];
  if (!(schema instanceof Schema)) throw new Error(`model("${name}") membutuhkan Schema`);

  const collName = pluralName(name);
  const paths = schema.paths;
  const uniques = Object.entries(paths).filter(([k, s]) => s.unique && k !== '_id').map(([k]) => k);
  let tail = Promise.resolve();
  let ver = 0;
  const cache = new Map();

  // ----- prototype dokumen -----
  const docProto = {};
  const def = (k, descr) => Object.defineProperty(docProto, k, Object.assign({ configurable: true, enumerable: false }, descr));

  function makeDoc(raw, isNew) {
    const doc = Object.create(docProto);
    Object.assign(doc, raw);
    Object.defineProperty(doc, '__isNew', { value: isNew, writable: true, enumerable: false });
    Object.defineProperty(doc, '__orig', { value: isNew ? {} : clone(raw), writable: true, enumerable: false });
    return doc;
  }

  const M = function (data) {
    const raw = clone(data || {});
    applyDefaults(paths, raw);
    return makeDoc(castDoc(paths, raw), true);
  };

  M.modelName = name;
  M.collName = collName;
  M.schema = schema;

  // ----- helpers internal -----
  const col = () => initDb().collection(collName);
  const toRaw = (snap) => Object.assign({ _id: snap.id }, fromFs(snap.data()));
  const toFs = (raw) => { const o = clone(raw); delete o._id; return o; };

  M._write = (fn) => {
    const p = tail.then(async () => {
      try { return await fn(); } finally { ver++; }
    });
    tail = p.catch(() => {});
    return p;
  };

  M._cached = async (key, fn) => {
    const e = cache.get(key);
    if (e && e.ver === ver && Date.now() - e.t < 60000) return clone(e.v);
    const v0 = ver;
    const v = await fn();
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    cache.set(key, { v: clone(v), ver: v0, t: Date.now() });
    return v;
  };

  M._getMany = async (ids) => {
    const uniq = [...new Set(ids.filter(validId))];
    if (!uniq.length) return [];
    const d = initDb();
    const out = [];
    for (let i = 0; i < uniq.length; i += 100) {
      const refs = uniq.slice(i, i + 100).map((id) => col().doc(id));
      const snaps = await d.getAll(...refs);
      for (const s of snaps) if (s.exists) out.push(toRaw(s));
    }
    return out;
  };

  M._fetch = async (filter) => {
    filter = filter || {};
    let docs;
    const id = filter._id;
    if (typeof id === 'string') {
      if (!validId(id)) return [];
      const s = await col().doc(id).get();
      docs = s.exists ? [toRaw(s)] : [];
    } else if (isOpObject(id) && Array.isArray(id.$in) && id.$in.every((x) => typeof x === 'string')) {
      docs = await M._getMany(id.$in);
    } else {
      let q = col();
      for (const [k, v] of planFilter(filter).pushed) q = q.where(k, '==', v);
      const s = await q.get();
      docs = s.docs.map(toRaw);
    }
    return docs.filter((x) => matches(x, filter));
  };

  M._count = async (filter) => {
    filter = filter || {};
    if (filter._id === undefined) {
      const { pushed, residual } = planFilter(filter);
      if (!residual) {
        try {
          let q = col();
          for (const [k, v] of pushed) q = q.where(k, '==', v);
          const s = await q.count().get();
          return s.data().count;
        } catch (_) { /* fallback ke baca dokumen */ }
      }
    }
    return (await M._fetch(filter)).length;
  };

  M._hydrate = (raw, withDefaults) => {
    const data = clone(raw);
    if (withDefaults) applyDefaults(paths, data);
    return makeDoc(data, false);
  };

  M._populate = async (docs, { path: p, select }) => {
    const spec = paths[p];
    const R = spec && spec.ref ? registry[spec.ref] : null;
    if (!R) return docs;
    const ids = [...new Set(docs.map((d) => d[p]).filter((x) => x != null).map(String))];
    const found = await R._getMany(ids);
    const map = new Map(found.map((x) => [x._id, x]));
    const sel = parseSelect(select);
    return docs.map((d) => {
      const c = Object.assign({}, d);
      const r = d[p] == null ? null : map.get(String(d[p]));
      c[p] = r ? clone(sel ? project(r, sel) : r) : null;
      return c;
    });
  };

  M._checkUnique = async (raw, touched) => {
    for (const k of uniques) {
      if (touched && !touched.has(k)) continue;
      const v = raw[k];
      if (v === undefined || v === null) continue;
      const others = await M._fetch({ [k]: v });
      if (others.some((o) => o._id !== raw._id)) throw dupError(M, k, v);
    }
  };

  M._persist = async (raw, touched) => {
    const updates = {};
    for (const k of touched) {
      updates[k] = raw[k] === undefined ? FieldValue.delete() : clone(raw[k]);
    }
    if (Object.keys(updates).length) await col().doc(raw._id).update(updates);
  };

  M._insert = async (raw) => {
    const errors = validatePaths(paths, raw, null);
    if (Object.keys(errors).length) throw new ValidationError(name, errors);
    if (!validId(raw._id)) throw new Error('_id tidak valid: ' + raw._id);
    await M._checkUnique(raw, null);
    try {
      await col().doc(raw._id).create(toFs(raw));
    } catch (e) {
      if (e && (e.code === 6 || /ALREADY_EXISTS/.test(String(e.message)))) throw dupError(M, '_id', raw._id);
      throw e;
    }
  };

  function applyUpdate(raw, update) {
    const touched = new Set();
    const ops = {};
    for (const [k, v] of Object.entries(update || {})) {
      if (k[0] === '$') ops[k] = Object.assign(ops[k] || {}, v);
      else (ops.$set || (ops.$set = {}))[k] = v;
    }
    const top = (k) => k.split('.')[0];
    for (const [k, v] of Object.entries(ops.$set || {})) {
      if (!paths[top(k)]) continue;
      if (v === undefined) { unsetPath(raw, k); touched.add(top(k)); continue; }
      const cast = k.includes('.') ? v : castValue(paths[k], v, k);
      setPath(raw, k, cast);
      touched.add(top(k));
    }
    for (const [k, v] of Object.entries(ops.$inc || {})) {
      if (!paths[top(k)]) continue;
      const n = Number(v);
      if (Number.isNaN(n)) throw castError(k, 'Number', v);
      const cur = getPath(raw, k);
      setPath(raw, k, (typeof cur === 'number' ? cur : 0) + n);
      touched.add(top(k));
    }
    for (const k of Object.keys(ops.$unset || {})) {
      unsetPath(raw, k);
      touched.add(top(k));
    }
    for (const [k, v] of Object.entries(ops.$push || {})) {
      if (!paths[top(k)]) continue;
      const cur = getPath(raw, k);
      const arr = Array.isArray(cur) ? cur.slice() : [];
      const spec = paths[k];
      const items = isPlain(v) && Array.isArray(v.$each) ? v.$each : [v];
      for (const it of items) arr.push(spec && spec.item ? castValue(spec.item, it, k) : it);
      setPath(raw, k, arr);
      touched.add(top(k));
    }
    return touched;
  }

  const finish = (q, raw) => {
    if (raw == null) return null;
    const sel = parseSelect(q._select);
    const r = sel ? project(raw, sel) : raw;
    return q._lean ? clone(r) : M._hydrate(r, !sel);
  };

  // ----- API statis -----
  async function runFind(q, filter, one) {
    const f = castFilter(paths, filter);
    let docs = await M._fetch(f);
    docs = applySort(docs, q._sort);
    if (q._skip) docs = docs.slice(q._skip);
    const lim = one ? 1 : q._limit;
    if (lim) docs = docs.slice(0, lim);
    if (q._distinct) {
      const seen = new Map();
      for (const d of docs) {
        const v = getPath(d, q._distinct);
        for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) seen.set(keyOf(x), x);
      }
      return [...seen.values()];
    }
    for (const p of q._populate || []) docs = await M._populate(docs, p);
    const sel = parseSelect(q._select);
    const out = docs.map((d) => {
      const r = sel ? project(d, sel) : d;
      return q._lean ? clone(r) : M._hydrate(r, !sel);
    });
    return one ? (out[0] || null) : out;
  }

  M.find = (filter, proj) => {
    const q = new Query(M, (qq) => runFind(qq, filter || {}, false));
    if (proj) q.select(proj);
    return q;
  };
  M.findOne = (filter, proj) => {
    const q = new Query(M, (qq) => runFind(qq, filter || {}, true));
    if (proj) q.select(proj);
    return q;
  };
  M.findById = (id, proj) => {
    if (id === undefined || id === null || id === '') return new Query(M, async () => null);
    return M.findOne({ _id: String(id) }, proj);
  };
  M.distinct = (field, filter) => M.find(filter || {}).distinct(field);
  M.exists = (filter) => new Query(M, async () => {
    const r = await M._fetch(castFilter(paths, filter || {}));
    return r.length ? { _id: r[0]._id } : null;
  });

  M.countDocuments = (filter) => new Query(M, () => {
    const f = castFilter(paths, filter || {});
    return M._cached('count|' + JSON.stringify(f), () => M._count(f));
  });
  M.estimatedDocumentCount = () => M.countDocuments({});

  M.aggregate = (pipeline) => new Query(M, () => M._cached('agg|' + JSON.stringify(pipeline), async () => {
    const stages = (pipeline || []).slice();
    let docs;
    if (stages[0] && stages[0].$match) {
      docs = await M._fetch(castFilter(paths, stages.shift().$match));
    } else {
      docs = await M._fetch({});
    }
    return runPipeline(docs, stages, paths);
  }));

  M.create = async (data) => {
    if (Array.isArray(data)) {
      const out = [];
      for (const d of data) out.push(await M.create(d));
      return out;
    }
    const doc = new M(data);
    await doc.save();
    return doc;
  };
  M.insertMany = (arr) => M.create(arr);

  async function upsertInsert(filter, update) {
    const base = {};
    for (const [k, v] of Object.entries(filter || {})) {
      if (k[0] !== '$' && !k.includes('.') && !isOpObject(v) && !(v instanceof RegExp)) base[k] = v;
    }
    const setOnInsert = (update && update.$setOnInsert) || {};
    const upd = {};
    for (const [k, v] of Object.entries(update || {})) if (k !== '$setOnInsert') upd[k] = v;
    Object.assign(base, castDoc(paths, setOnInsert));
    applyUpdate(base, upd);
    applyDefaults(paths, base);
    const raw = castDoc(paths, base);
    await M._insert(raw);
    return raw;
  }

  M.findOneAndUpdate = (filter, update, opts) => {
    opts = opts || {};
    return new Query(M, (q) => M._write(async () => {
      const f = castFilter(paths, filter);
      const docs = applySort(await M._fetch(f), q._sort);
      const raw = docs[0];
      if (!raw) {
        if (!opts.upsert) return null;
        const created = await upsertInsert(f, update);
        return opts.new || opts.returnDocument === 'after' ? finish(q, created) : null;
      }
      const before = clone(raw);
      const touched = applyUpdate(raw, update);
      if (opts.runValidators) {
        const errors = validatePaths(paths, raw, touched);
        if (Object.keys(errors).length) throw new ValidationError(name, errors);
      }
      await M._checkUnique(raw, touched);
      await M._persist(raw, touched);
      return finish(q, opts.new || opts.returnDocument === 'after' ? raw : before);
    }));
  };
  M.findByIdAndUpdate = (id, update, opts) => {
    if (id === undefined || id === null || id === '') return new Query(M, async () => null);
    return M.findOneAndUpdate({ _id: String(id) }, update, opts);
  };

  async function updateImpl(filter, update, opts, many) {
    opts = opts || {};
    const f = castFilter(paths, filter);
    const docs = await M._fetch(f);
    const targets = many ? docs : docs.slice(0, 1);
    if (!targets.length) {
      if (opts.upsert && !many) {
        const created = await upsertInsert(f, update);
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: created._id };
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }
    for (const raw of targets) {
      const touched = applyUpdate(raw, update);
      if (opts.runValidators) {
        const errors = validatePaths(paths, raw, touched);
        if (Object.keys(errors).length) throw new ValidationError(name, errors);
      }
      await M._checkUnique(raw, touched);
      await M._persist(raw, touched);
    }
    return { acknowledged: true, matchedCount: targets.length, modifiedCount: targets.length, upsertedCount: 0 };
  }
  M.updateOne = (filter, update, opts) => new Query(M, () => M._write(() => updateImpl(filter, update, opts, false)));
  M.updateMany = (filter, update, opts) => new Query(M, () => M._write(() => updateImpl(filter, update, opts, true)));

  async function deleteDocs(raws) {
    const d = initDb();
    for (let i = 0; i < raws.length; i += 400) {
      const batch = d.batch();
      for (const r of raws.slice(i, i + 400)) batch.delete(col().doc(r._id));
      await batch.commit();
    }
    return { acknowledged: true, deletedCount: raws.length };
  }
  M.deleteOne = (filter) => new Query(M, () => M._write(async () => {
    const docs = await M._fetch(castFilter(paths, filter));
    return deleteDocs(docs.slice(0, 1));
  }));
  M.deleteMany = (filter) => new Query(M, () => M._write(async () => {
    const docs = await M._fetch(castFilter(paths, filter));
    return deleteDocs(docs);
  }));
  M.findByIdAndDelete = (id) => new Query(M, (q) => M._write(async () => {
    if (id === undefined || id === null || id === '') return null;
    const docs = await M._fetch({ _id: String(id) });
    if (!docs.length) return null;
    await deleteDocs(docs);
    return finish(q, docs[0]);
  }));

  // akses "driver mentah" yang dipakai migrasi (collection.updateMany dengan pipeline)
  M.collection = {
    updateMany: (filter, update) => M._write(async () => {
      const docs = await M._fetch(filter || {});
      let modified = 0;
      for (const raw of docs) {
        const touched = new Set();
        if (Array.isArray(update)) {
          for (const stage of update) {
            const body = stage.$set || stage.$addFields;
            if (!body) throw new Error('Stage update pipeline belum didukung');
            for (const [k, ex] of Object.entries(body)) { setPath(raw, k, ev(ex, raw)); touched.add(k.split('.')[0]); }
          }
        } else {
          for (const k of applyUpdate(raw, update)) touched.add(k);
        }
        await M._persist(raw, touched);
        modified++;
      }
      return { acknowledged: true, matchedCount: docs.length, modifiedCount: modified };
    })
  };

  // ----- method dokumen -----
  def('save', {
    value: function save() {
      const doc = this;
      return M._write(async () => {
        if (doc.__isNew) {
          const raw = castDoc(paths, clone(doc));
          applyDefaults(paths, raw);
          Object.assign(doc, raw);
          await M._insert(raw);
          doc.__isNew = false;
          doc.__orig = clone(raw);
          return doc;
        }
        const cur = clone(doc);
        const orig = doc.__orig || {};
        const touched = new Set();
        for (const k of new Set([...Object.keys(cur), ...Object.keys(orig)])) {
          if (k === '_id') continue;
          if (keyOf(cur[k]) !== keyOf(orig[k])) touched.add(k);
        }
        if (!touched.size) return doc;
        const raw = cur;
        for (const k of touched) {
          if (!paths[k]) { delete raw[k]; touched.delete(k); continue; }
          if (raw[k] !== undefined) raw[k] = castValue(paths[k], raw[k], k);
        }
        const errors = validatePaths(paths, raw, touched);
        if (Object.keys(errors).length) throw new ValidationError(name, errors);
        await M._checkUnique(raw, touched);
        await M._persist(raw, touched);
        Object.assign(doc, raw);
        doc.__orig = clone(raw);
        return doc;
      });
    }
  });
  def('validate', {
    value: async function validate() {
      const errors = validatePaths(paths, castDoc(paths, clone(this)), null);
      if (Object.keys(errors).length) throw new ValidationError(name, errors);
    }
  });
  def('toObject', { value: function toObject() { return clone(this); } });
  def('toJSON', { value: function toJSON() { return clone(this); } });
  def('deleteOne', {
    value: function deleteOne() { return M.deleteOne({ _id: this._id }).exec(); }
  });
  def('remove', {
    value: function remove() { return M.deleteOne({ _id: this._id }).exec(); }
  });
  def('id', { get: function () { return this._id === undefined ? undefined : String(this._id); } });
  def('isNew', { get: function () { return this.__isNew; } });

  registry[name] = M;
  return M;
}

// ======================================================================
// Ekspor (bentuk mirip `odm`)
// ======================================================================
const odm = {
  Schema,
  model,
  models: registry,
  connect,
  connection,
  ValidationError,
  Types: { ObjectId: Object.assign(ObjectIdType, { isValid: (v) => validId(String(v)) }) },
  isValidObjectId: (v) => validId(String(v)),
  set() {},
  // dipakai untuk pengujian: suntik Firestore palsu
  __setDb(fakeDb, fakeFieldValue) { db = fakeDb; FieldValue = fakeFieldValue; }
};

module.exports = odm;
