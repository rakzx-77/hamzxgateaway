require('dotenv').config();
const express = require('express');
const odm = require('./lib/firestore-odm'); // Firestore (ODM internal)
const session = require('express-session');
const MemoryStore = require('memorystore')(session);
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { Telegraf } = require('telegraf');
const archiver = require('archiver');
const ipGuard = require('./lib/ipguard');
const registerBotSettings = require('./lib/bot-settings');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const serverless = require('./lib/vercel');
const ON_VERCEL = serverless.ON_VERCEL;
const WRITE_DIR = ON_VERCEL ? '/tmp' : path.join(__dirname, 'public');

// ================== CUSTOM ID PREFIX ==================
const startId = {
  apikey: 'PZE',
  invoice: 'HP',
  withdraw: 'WD',
  transaction: 'TRX'
};

// ================== MIDDLEWARE DASAR ==================
let ready; // diisi saat koneksi Firestore dimulai
if (ON_VERCEL) serverless.routes(app, () => ({ ready, botManager, checkMutasi, wdTick }));
app.use(ipGuard.middleware);
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
if (ON_VERCEL) for (const d of ['qris', 'uploads', 'receipts']) app.use('/' + d, express.static('/tmp/' + d));
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  store: ON_VERCEL ? serverless.sessionStore(session) : new MemoryStore({ checkPeriod: 86400000 }),
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ================== RATE LIMITER ==================
const Limiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 5,
  handler: (req, res) => {
    ipGuard.strike(req, 0.5, 'Spam login/register/lupa password');
    req.session.errorMsg = 'Terlalu banyak percobaan. Silakan coba lagi setelah 5 menit.';
    res.redirect('/login');
  }
});

const ApiLimiter = rateLimit({
  windowMs: 5 * 1000,
  max: 1,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    ipGuard.strike(req, 0.25, 'Spam request API');
    res.json({
      success: false,
      message: 'Terlalu banyak request. Tunggu 5 detik lalu coba lagi.'
    });
  }
});

// ================== FIRESTORE CONNECTION ==================
let botManager = null;

ready = odm.connect()
  .then(async () => {
    console.log('✅ Firestore terhubung');
    await migrateApiKeyPrefix();
    await seed();
    await ipGuard.init({ onBlock: (entries) => (botManager ? botManager.notifyIpBlocked(entries) : null) });
    botManager = new BotManager({ Setting, User, Transaction, Stats, ApiKey });
    await botManager.init();
    await botManager.manageBot();
    if (!ON_VERCEL) startManualWdMaintenanceWatcher();
  })
  .catch(err => console.error('❌ Firestore gagal:', err.message || err));

// ================== LOG CHANNEL: WD MANUAL DITUTUP / DIBUKA KEMBALI ==================
// Cek tiap 30 detik. Kirim log hanya saat status berubah; status terakhir disimpan di file
// agar restart server tidak mengirim log dobel. Saat pertama kali jalan, hanya mencatat status.
const WD_MANUAL_STATE_FILE = path.join(__dirname, '.wd_manual_state.json');
function createWdTick() {
  let busy = false;
  const fileState = {
    read: () => { try { return JSON.parse(fs.readFileSync(WD_MANUAL_STATE_FILE, 'utf8')).closed; } catch (e) { return null; } },
    write: (closed) => { try { fs.writeFileSync(WD_MANUAL_STATE_FILE, JSON.stringify({ closed, at: new Date().toISOString() })); } catch (e) {} }
  };
  const state = ON_VERCEL ? serverless.wdState : fileState;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (!botManager || !botManager.isRunning()) return;
      const settings = await getSettings();
      const closure = manualWithdrawClosure(settings);
      const prev = await state.read();
      if (prev === null) { await state.write(!!closure.closed); return; }
      if (prev === !!closure.closed) return;
      if (!closure.hours) {
        // jam tutup dimatikan admin saat sedang ditutup: anggap selesai, tanpa jam
        closure.hours = '';
      }
      const ok = await botManager.notifyManualWdMaintenance(!!closure.closed, closure);
      if (ok) await state.write(!!closure.closed);
    } catch (e) {
      console.error('Watcher maintenance WD gagal:', e.message);
    } finally { busy = false; }
  };
  return tick;
}
const wdTick = createWdTick();
function startManualWdMaintenanceWatcher() {
  setInterval(wdTick, 30 * 1000).unref?.();
  setTimeout(wdTick, 5000);
}

// ================== CUSTOM ID GENERATOR ==================
function generateCustomId(prefix) {
  const len = 12 - prefix.length;
  const randomHex = crypto.randomBytes(Math.ceil(len / 2)).toString('hex').substring(0, len);
  return prefix + randomHex;
}

function generateApiKey() {
  return startId.apikey + '_' + crypto.randomUUID().replace(/-/g, '').substring(0, 16);
}

// ================== MIGRASI PREFIX API KEY (PII_ -> PZE_) ==================
async function migrateApiKeyPrefix() {
  try {
    const res = await ApiKey.collection.updateMany(
      { key: { $regex: '^PII_' } },
      [{ $set: { key: { $concat: ['PZE_', { $substrCP: ['$key', 4, { $strLenCP: '$key' }] }] } } }]
    );
    if (res.modifiedCount) console.log(`🔑 API key diubah PII_ -> PZE_: ${res.modifiedCount} key`);
  } catch (e) {
    console.error('Migrasi prefix API key gagal:', e.message);
  }
}

// ================== MIRROR GAMBAR QRIS KE SERVER SENDIRI ==================
// Gambar QRIS dari provider (mis. Pixhost) bisa diblok saat diambil Telegram/klien lain.
// Download di sini lalu sajikan dari domain sendiri.
const QRIS_DIR = path.join(WRITE_DIR, 'qris');
try { fs.mkdirSync(QRIS_DIR, { recursive: true }); } catch (e) {}

async function mirrorQrisImage(url, name) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return url;
  if (url.startsWith((process.env.SITE_URL || 'https://paizeepay.my.id'))) return url;
  try {
    const resp = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 20000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36' }
    });
    const type = String(resp.headers['content-type'] || '');
    if (!type.startsWith('image/')) throw new Error('bukan gambar: ' + type);
    const ext = type.includes('jpeg') ? 'jpg' : 'png';
    const file = `${String(name).replace(/[^a-zA-Z0-9_-]/g, '')}.${ext}`;
    fs.writeFileSync(path.join(QRIS_DIR, file), Buffer.from(resp.data));
    const base = (process.env.SITE_URL || 'https://paizeepay.my.id').replace(/\/+$/, '');
    return `${base}/qris/${file}`;
  } catch (e) {
    console.error('Mirror QRIS gagal, pakai URL asli:', e.message);
    return url;
  }
}


// ================== QRIS STATIS -> DINAMIS (LOKAL) ==================
function qrisCrc16(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseQrisTlv(str) {
  const out = [];
  let i = 0;
  while (i + 4 <= str.length) {
    const tag = str.substr(i, 2);
    const len = parseInt(str.substr(i + 2, 2), 10);
    if (isNaN(len) || i + 4 + len > str.length) throw new Error('Format QRIS tidak valid');
    out.push({ tag, value: str.substr(i + 4, len) });
    i += 4 + len;
  }
  return out;
}

function buildDynamicQris(staticQr, amount) {
  const raw = String(staticQr || '').trim();
  if (!raw.startsWith('000201')) throw new Error('String QRIS statis tidak valid');
  const nominal = String(Math.round(Number(amount)));
  if (!/^\d+$/.test(nominal) || Number(nominal) <= 0) throw new Error('Nominal QRIS tidak valid');
  const items = parseQrisTlv(raw).filter(t => t.tag !== '63' && t.tag !== '54');
  const point = items.find(t => t.tag === '01');
  if (point) point.value = '12';
  let idx = items.findIndex(t => parseInt(t.tag, 10) > 54);
  if (idx === -1) idx = items.length;
  items.splice(idx, 0, { tag: '54', value: nominal });
  const body = items.map(t => t.tag + String(t.value.length).padStart(2, '0') + t.value).join('') + '6304';
  return body + qrisCrc16(body);
}

async function generateLocalQrisImage(staticQr, amount, name) {
  const qrString = buildDynamicQris(staticQr, amount);
  let QRCode = null;
  try { QRCode = require('qrcode'); } catch (e) {}
  if (!QRCode) return qrImageUrl(qrString);
  const file = `${String(name).replace(/[^a-zA-Z0-9_-]/g, '')}.png`;
  await QRCode.toFile(path.join(QRIS_DIR, file), qrString, { width: 500, margin: 2, errorCorrectionLevel: 'M' });
  const base = (process.env.SITE_URL || 'https://paizeepay.my.id').replace(/\/+$/, '');
  return `${base}/qris/${file}`;
}

// Hapus file QRIS lebih dari 2 hari
setInterval(() => {
  try {
    const limit = Date.now() - 2 * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(QRIS_DIR)) {
      const fp = path.join(QRIS_DIR, f);
      if (fs.statSync(fp).mtimeMs < limit) fs.unlinkSync(fp);
    }
  } catch (e) {}
}, 6 * 60 * 60 * 1000).unref();

// ================== MODELS (Firestore ODM) ==================
const userSchema = new odm.Schema({
  username: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    validate: {
      validator: function(v) { return /^[a-zA-Z0-9]+$/.test(v); },
      message: 'Username hanya boleh berisi huruf dan angka (tanpa spasi atau simbol)'
    },
    maxlength: [15, 'Username maksimal 15 karakter']
  },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  balance: { type: Number, default: 0 },
  pendingBalance: { type: Number, default: 0 },
  role: { type: String, default: 'user', enum: ['user', 'admin'] },
  suspended: { type: Boolean, default: false },
  resetPasswordToken: String,
  resetPasswordExpires: Date,
  projectName: { type: String, default: '' },
  callbackUrl: { type: String, default: '' },
  merchantLogoUrl: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
});
const User = odm.model('User', userSchema);

const transactionSchema = new odm.Schema({
  _id: { type: String, default: () => generateCustomId(startId.transaction) },
  userId: { type: odm.Schema.Types.ObjectId, ref: 'User' },
  type: { type: String, enum: ['deposit', 'withdraw'] },
  amount: Number,
  fee: Number,
  total: Number,
  qris_image: String,
  trxid: String,
  mutationId: { type: String, default: null },
  expiredAt: Date,
  status: { type: String, default: 'pending', enum: ['pending', 'paid', 'expired', 'success', 'rejected', 'cancelled'] },
  reference: String,
  createdAt: { type: Date, default: Date.now },
  adminNote: String,
  completedAt: Date,
  method: String,
  accountNumber: String,
  accountName: String,
  instant: { type: Boolean, default: false },
  destination: String,
  h2hRefId: String,
  h2hResponse: String,
  methodCode: String,
  balanceAfter: { type: Number, default: null },
  gateway: { type: String, default: '' },
  pending: { type: Boolean, default: false },
  settleAt: Date,
  releasedAt: Date
});
const Transaction = odm.model('Transaction', transactionSchema);

const apiKeySchema = new odm.Schema({
  userId: { type: odm.Schema.Types.ObjectId, ref: 'User' },
  key: { type: String, unique: true },
  createdAt: { type: Date, default: Date.now }
});
const ApiKey = odm.model('ApiKey', apiKeySchema);

const notificationSchema = new odm.Schema({
  userId: { type: odm.Schema.Types.ObjectId, ref: 'User' },
  type: { type: String, enum: ['wd_approved', 'wd_rejected'] },
  title: String,
  message: String,
  transactionId: String,
  read: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});
const Notification = odm.model('Notification', notificationSchema);

const settingSchema = new odm.Schema({
  name: { type: String, default: 'paizeepay' },
  title: { type: String, default: 'Layanan Payment Gateway' },
  description: { type: String, default: 'Terima pembayaran melalui QRIS Payment untuk Aplikasi atau Platform Bisnis kamu dengan mudah, cepat, dan aman.' },
  contactDeveloper: { type: String, default: 'https://t.me/paizee404' },
  channelInformation: { type: String, default: 'https://whatsapp.com/channel/0029Vb94AwWHVvTRS5COlZ0o' },
  minDeposit: { type: Number, default: 1000 },
  minWithdraw: { type: Number, default: 5000 },
  minFee: { type: Number, default: 0 },
  maxFee: { type: Number, default: 500 },
  checkInterval: { type: Number, default: 30 },
  qrisExpiredMinutes: { type: Number, default: 30 },
  smtpUser: { type: String, default: '' },
  smtpPass: { type: String, default: '' },
  logoUrl: { type: String, default: 'https://h.uguu.se/zmNvbudp.jpg' },
  gopayDomain: { type: String, default: 'gomerch.vercel.app' },
  gopayToken: { type: String, default: '' },
  gopayStaticQr: { type: String, default: '' },
  gopayRefreshToken: { type: String, default: '' },
  paymentGateway: { type: String, default: 'gopaymerchant', enum: ['gopaymerchant', 'orderkuota', 'pakasir', 'xendit', 'midtrans', 'casaku', 'klikqris', 'shopeepay'] },
  orderkuotaDomain: { type: String, default: '' },
  orderkuotaApiKey: { type: String, default: '' },
  orderkuotaUsername: { type: String, default: '' },
  orderkuotaToken: { type: String, default: '' },
  pakasirSlug: { type: String, default: '' },
  pakasirApiKey: { type: String, default: '' },
  xenditSecretKey: { type: String, default: '' },
  midtransServerKey: { type: String, default: '' },
  midtransClientKey: { type: String, default: '' },
  midtransProduction: { type: Boolean, default: false },
  casakuLicenseKey: { type: String, default: '' },
  casakuQrId: { type: String, default: '' },
  casakuPackageIds: { type: String, default: 'id.dana' },
  casakuPrefix: { type: String, default: 'CSK' },
  klikqrisApiKey: { type: String, default: '' },
  klikqrisMerchantId: { type: String, default: '' },
  klikqrisCallbackUrl: { type: String, default: '' },
  shopeepayClientId: { type: String, default: '' },
  shopeepayClientSecret: { type: String, default: '' },
  shopeepayMerchantId: { type: String, default: '' },
  shopeepayExternalStoreId: { type: String, default: '' },
  shopeepayTerminalId: { type: String, default: '' },
  shopeepayPrivateKey: { type: String, default: '' },
  shopeepayPublicKey: { type: String, default: '' },
  shopeepayChannelId: { type: String, default: 'WEB' },
  shopeepayProduction: { type: Boolean, default: false },
  telegramChannelId: { type: String, default: '' },
  withdrawMethods: {
    type: [
      {
        name: { type: String, required: true },
        fee: { type: Number, required: true, default: 1000 },
        min: { type: Number, default: 0 },
        max: { type: Number, default: 1000000 }
      }
    ],
    default: [
      { name: 'Dana', fee: 1000, min: 10000, max: 1000000 },
      { name: 'GoPay', fee: 2000, min: 10000, max: 1000000 }
    ]
  },
  h2hIdMerchant: { type: String, default: '' },
  h2hPin: { type: String, default: '' },
  h2hPassword: { type: String, default: '' },
  instantWithdrawMethods: {
    type: [
      {
        name: { type: String, required: true },
        code: { type: String, required: true },
        fee: { type: Number, required: true, default: 1000 },
        minAmount: { type: Number, required: true, default: 10000 },
        maxAmount: { type: Number, default: 1000000 },
        active: { type: Boolean, default: true }
      }
    ],
    default: [
      { name: 'Dana', code: 'BBSD', fee: 1000, minAmount: 10000, maxAmount: 1000000, active: true },
      { name: 'GoPay', code: 'BBSGOP', fee: 2000, minAmount: 10000, maxAmount: 1000000, active: true }
    ]
  },
  withdrawHolidayDays: { type: [Number], default: [0] },
  withdrawHolidayManualOnly: { type: Boolean, default: true },
  // Jam tutup withdraw MANUAL (WIB, harian), satu pengaturan: "12:00 - 17:00" = tutup 12:00, buka lagi 17:00.
  // Kosong = tidak ada jam tutup. Boleh melewati tengah malam (mis. "22:00 - 06:00").
  withdrawManualCloseHours: { type: String, default: '' },
  // (lama, dipindah otomatis ke withdrawManualCloseHours)
  withdrawManualCloseEnabled: { type: Boolean, default: false },
  withdrawManualCloseStart: { type: Number, default: 0 },
  withdrawManualCloseEnd: { type: Number, default: 6 },
  socialPopupEnabled: { type: Boolean, default: true },
  socialWhatsappUrl: { type: String, default: '' },
  socialYoutubeUrl: { type: String, default: '' },
  socialTiktokUrl: { type: String, default: '' },
  socialInstagramUrl: { type: String, default: '' }
});
const Setting = odm.model('Setting', settingSchema);

const statsSchema = new odm.Schema({
  totalDepositAmount: { type: Number, default: 0 },
  totalDepositFee: { type: Number, default: 0 },
  totalWithdrawAmount: { type: Number, default: 0 },
  totalWithdrawFee: { type: Number, default: 0 },
  totalUsers: { type: Number, default: 0 },
  totalTransactions: { type: Number, default: 0 },
  totalUserBalance: { type: Number, default: 0 }
});
const Stats = odm.model('Stats', statsSchema);

// ================== UPLOAD CONFIGURATIONS ==================
const uploadsDir = path.join(WRITE_DIR, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const logoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || '.png').toLowerCase().replace(/[^.a-z0-9]/g, '');
    cb(null, 'logo-' + Date.now() + ext);
  }
});

const logoUpload = multer({
  storage: logoStorage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Hanya file gambar yang diizinkan'), false);
    cb(null, true);
  }
});

// ================== ANTI-DUPLICATE HELPER ==================
async function createWithRetry(Model, data, maxRetries = 5, customIdGen = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      if (customIdGen && !data._id) data._id = customIdGen();
      return await Model.create(data);
    } catch (err) {
      if (err.code === 11000 && attempt < maxRetries - 1) {
        if (customIdGen) data._id = customIdGen();
        else if (Model === ApiKey) data.key = generateApiKey();
        continue;
      }
      throw err;
    }
  }
  throw new Error('Gagal membuat dokumen setelah beberapa kali percobaan (duplicate ID)');
}

// ================== POPUP SOSIAL ADMIN ==================
// Isi link default di sini kalau mau diatur lewat server.js.
// Kalau kolom di /pengaturan (bot) diisi, itu yang dipakai; kalau kosong, pakai nilai di bawah ini.
const SOCIAL_DEFAULTS = {
  whatsapp: 'https://whatsapp.com/channel/0029Vb94AwWHVvTRS5COlZ0o',   // contoh: 'https://whatsapp.com/channel/xxxx'
  youtube: '',    // contoh: 'https://youtube.com/@namakamu'
  tiktok: '',     // contoh: 'https://tiktok.com/@namakamu'
  instagram: ''   // contoh: 'https://instagram.com/namakamu'
};

function cleanSocialUrl(v) {
  let u = String(v || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[a-z0-9.-]+:\d+/i.test(u)) return '';
    u = 'https://' + u.replace(/^\/+/, '');
  }
  return /^https?:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(u) ? u : '';
}

function getSocialLinks(settings) {
  if (!settings || settings.socialPopupEnabled === false) return [];
  const items = [
    { key: 'whatsapp', label: 'Channel WhatsApp Admin', url: cleanSocialUrl(settings.socialWhatsappUrl) || cleanSocialUrl(SOCIAL_DEFAULTS.whatsapp) },
    { key: 'youtube', label: 'Channel YouTube Admin', url: cleanSocialUrl(settings.socialYoutubeUrl) || cleanSocialUrl(SOCIAL_DEFAULTS.youtube) },
    { key: 'tiktok', label: 'TikTok Admin', url: cleanSocialUrl(settings.socialTiktokUrl) || cleanSocialUrl(SOCIAL_DEFAULTS.tiktok) },
    { key: 'instagram', label: 'Instagram Admin', url: cleanSocialUrl(settings.socialInstagramUrl) || cleanSocialUrl(SOCIAL_DEFAULTS.instagram) }
  ];
  return items.filter(i => i.url);
}

// ================== HELPERS ==================
async function getSettings() {
  let s = await Setting.findOne();
  if (!s) s = await Setting.create({});
  // Migrasi sekali: jam tutup WD manual lama (3 field) -> satu pengaturan jam
  if (s.withdrawManualCloseEnabled && !String(s.withdrawManualCloseHours || '').trim()) {
    try {
      const p2 = (n) => String(Math.min(23, Math.max(0, parseInt(n, 10) || 0))).padStart(2, '0');
      if (parseInt(s.withdrawManualCloseStart, 10) !== parseInt(s.withdrawManualCloseEnd, 10)) {
        s.withdrawManualCloseHours = `${p2(s.withdrawManualCloseStart)}:00 - ${p2(s.withdrawManualCloseEnd)}:00`;
      }
      s.withdrawManualCloseEnabled = false;
      await s.save();
    } catch (e) { console.error('Migrasi jam tutup WD gagal:', e.message); }
  }
  return s;
}

async function computeStats() {
  const [depositAgg, withdrawAgg, totalUsers, totalTrx, balanceAgg] = await Promise.all([
    Transaction.aggregate([{ $match: { type: 'deposit', status: 'paid' } }, { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalFee: { $sum: '$fee' } } }]),
    Transaction.aggregate([{ $match: { type: 'withdraw', status: 'success' } }, { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalFee: { $sum: '$fee' } } }]),
    User.countDocuments({ role: 'user' }),
    Transaction.countDocuments(),
    User.aggregate([{ $match: { role: 'user' } }, { $group: { _id: null, totalBalance: { $sum: '$balance' } } }])
  ]);

  const dAmount = depositAgg[0]?.totalAmount || 0;
  const dFee = depositAgg[0]?.totalFee || 0;
  const wAmount = withdrawAgg[0]?.totalAmount || 0;
  const wFee = withdrawAgg[0]?.totalFee || 0;
  const totalUserBalance = balanceAgg[0]?.totalBalance || 0;

  await Stats.findOneAndUpdate({}, {
    totalDepositAmount: dAmount,
    totalDepositFee: dFee,
    totalWithdrawAmount: wAmount,
    totalWithdrawFee: wFee,
    totalUsers,
    totalTransactions: totalTrx,
    totalUserBalance
  }, { upsert: true });

  return { totalDepositAmount: dAmount, totalDepositFee: dFee, totalWithdrawAmount: wAmount, totalWithdrawFee: wFee, totalUsers, totalTransactions: totalTrx, totalUserBalance };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex') === hash;
}

async function sendWebhook(user, event, data) {
  if (!user || !user.callbackUrl) return;
  try {
    await axios.post(user.callbackUrl, { event, data, timestamp: new Date().toISOString() }, { timeout: 5000, headers: { 'Content-Type': 'application/json' } });
  } catch (err) { console.error(`Callback gagal untuk user ${user.username}:`, err.message); }
}

// ================== WAKTU WIB & SALDO TERTUNDA ==================
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function jakartaParts(date = new Date()) {
  const j = new Date(date.getTime() + WIB_OFFSET_MS);
  return { year: j.getUTCFullYear(), month: j.getUTCMonth(), day: j.getUTCDate(), hour: j.getUTCHours(), minute: j.getUTCMinutes(), weekday: j.getUTCDay() };
}

function jakartaDateAt(year, month, day, hour) {
  return new Date(Date.UTC(year, month, day, hour, 0, 0) - WIB_OFFSET_MS);
}

// "12:00 - 17:00" / "12-17" / "12.00 s/d 17.00" -> { start, end } dalam menit sejak 00:00; null bila tidak valid
function parseCloseHours(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|—|s\/d|sd|sampai|hingga|to)\s*(\d{1,2})(?:[:.](\d{2}))?$/i);
  if (!m) return null;
  const h1 = parseInt(m[1], 10), m1 = m[2] ? parseInt(m[2], 10) : 0;
  const h2 = parseInt(m[3], 10), m2 = m[4] ? parseInt(m[4], 10) : 0;
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return null;
  const start = h1 * 60 + m1, end = h2 * 60 + m2;
  if (start === end) return null;
  return { start, end };
}

function manualWithdrawClosure(settings, date = new Date()) {
  if (!settings) return { closed: false };
  let range = parseCloseHours(settings.withdrawManualCloseHours);
  // kompatibilitas pengaturan lama (3 field) bila belum dipindah
  if (!range && settings.withdrawManualCloseEnabled) {
    const clamp = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(23, Math.max(0, n)) : d; };
    const st = clamp(settings.withdrawManualCloseStart, 0), en = clamp(settings.withdrawManualCloseEnd, 6);
    if (st !== en) range = { start: st * 60, end: en * 60 };
  }
  if (!range) return { closed: false };
  const p = jakartaParts(date);
  const now = p.hour * 60 + p.minute;
  const closed = range.start < range.end ? (now >= range.start && now < range.end) : (now >= range.start || now < range.end);
  const fmt = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  return {
    closed,
    hours: `${fmt(range.start)} - ${fmt(range.end)}`,
    reopenAt: fmt(range.end),
    message: `WD manual sedang ditutup (${fmt(range.start)} - ${fmt(range.end)} WIB). Dibuka kembali pukul ${fmt(range.end)} WIB.`
  };
}

function isWithdrawHoliday(settings, date = new Date()) {
  const days = (settings.withdrawHolidayDays && settings.withdrawHolidayDays.length) ? settings.withdrawHolidayDays : [0];
  return days.includes(jakartaParts(date).weekday);
}

async function creditDepositAmount(dep, settings) {
  // Deposit langsung masuk ke saldo utama (tanpa saldo tertahan)
  await User.findByIdAndUpdate(dep.userId, { $inc: { balance: dep.amount } });
  const updatedUser = await User.findById(dep.userId);
  await Transaction.findByIdAndUpdate(dep._id, { balanceAfter: updatedUser.balance });
  return updatedUser;
}

// Migrasi satu kali: saldo tertahan lama (sisa sebelum fitur dihapus) langsung dicairkan ke saldo utama
async function releaseLegacyPendingBalances() {
  try {
    const now = new Date();
    const legacy = await Transaction.find({ type: 'deposit', pending: true });
    for (const dep of legacy) {
      const updatedUser = await User.findOneAndUpdate(
        { _id: dep.userId, pendingBalance: { $gte: dep.amount } },
        { $inc: { pendingBalance: -dep.amount, balance: dep.amount } },
        { new: true }
      );
      if (!updatedUser) { await Transaction.findByIdAndUpdate(dep._id, { pending: false }); continue; }
      await Transaction.findByIdAndUpdate(dep._id, { pending: false, releasedAt: now, balanceAfter: updatedUser.balance });
      const userFull = await User.findById(dep.userId).lean();
      sendWebhook(userFull, 'balance.released', { invoice_id: dep._id, amount: dep.amount, balance_after: updatedUser.balance });
    }
    // Sisa pendingBalance tanpa transaksi pending (jika ada) juga dipindah ke saldo utama
    const leftovers = await User.find({ pendingBalance: { $gt: 0 } });
    for (const u of leftovers) {
      const amt = Number(u.pendingBalance) || 0;
      if (amt <= 0) continue;
      await User.findOneAndUpdate(
        { _id: u._id, pendingBalance: { $gte: amt } },
        { $inc: { pendingBalance: -amt, balance: amt } }
      );
    }
  } catch (err) {
    console.error('releaseLegacyPendingBalances error:', err.message);
    if (botManager) botManager.notifyError('releaseLegacyPendingBalances', err.message);
  }
}

// ================== GATEWAY PEMBAYARAN: PAKASIR / XENDIT / MIDTRANS ==================
function qrImageUrl(rawString) {
  return `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(rawString)}`;
}

const PAKASIR_BASE_URL = 'https://app.pakasir.com/api/v2';

function pakasirHeaders(settings) {
  return { 'Content-Type': 'application/json', 'X-Api-Key': settings.pakasirApiKey };
}

async function createPakasirQris(orderId, amount, settings) {
  const url = `${PAKASIR_BASE_URL}/create-transaction/${encodeURIComponent(settings.pakasirSlug)}/${encodeURIComponent(orderId)}`;
  const resp = await axios.post(url, { method: 'qris', amount }, { headers: pakasirHeaders(settings), timeout: 20000 });
  const data = resp.data?.payment || resp.data;
  if (!data?.txn_id || !data?.qr_string) throw new Error('Gagal membuat QRIS Pakasir');
  return { trxid: data.txn_id, qrisImage: qrImageUrl(data.qr_string) };
}

async function checkPakasirStatus(dep, settings) {
  const url = `${PAKASIR_BASE_URL}/transaction-status/${encodeURIComponent(settings.pakasirSlug)}/${encodeURIComponent(dep.trxid)}`;
  const resp = await axios.get(url, { headers: { 'X-Api-Key': settings.pakasirApiKey }, timeout: 20000 });
  const status = resp.data?.status || resp.data?.transaction?.status || '';
  return String(status).toLowerCase() === 'completed';
}

async function cancelPakasirTransaction(dep, settings) {
  const url = `${PAKASIR_BASE_URL}/cancel-transaction/${encodeURIComponent(settings.pakasirSlug)}/${encodeURIComponent(dep.trxid)}`;
  await axios.post(url, {}, { headers: pakasirHeaders(settings), timeout: 20000 });
}

function xenditClient(settings) {
  return axios.create({ baseURL: 'https://api.xendit.co', auth: { username: settings.xenditSecretKey, password: '' }, headers: { 'Content-Type': 'application/json' } });
}

async function createXenditQris(orderId, amount, settings) {
  const { data } = await xenditClient(settings).post('/v3/payment_requests', {
    reference_id: orderId,
    type: 'PAY',
    country: 'ID',
    currency: 'IDR',
    request_amount: amount,
    channel_properties: { qr_string_type: 'DYNAMIC' },
    capture_method: 'AUTOMATIC',
    description: `Deposit ${orderId}`
  });
  const qrString = data?.channel_properties?.qr_string || data?.actions?.find(a => a.type === 'PRESENT_TO_CUSTOMER')?.value;
  if (!qrString) throw new Error('Gagal membuat QRIS Xendit');
  return { trxid: data.payment_request_id, qrisImage: qrImageUrl(qrString) };
}

async function checkXenditStatus(dep, settings) {
  const { data } = await xenditClient(settings).get(`/v3/payment_requests/${dep.trxid}`);
  return String(data?.status || '').toUpperCase() === 'SUCCEEDED';
}

async function createXenditPayout(refId, amount, channelCode, accountNumber, settings) {
  const { data } = await xenditClient(settings).post('/v3/payouts', {
    reference_id: refId,
    currency: 'IDR',
    amount,
    channel_properties: { account_number: accountNumber },
    channel_code: channelCode,
    description: 'Withdrawal'
  });
  return data;
}

function midtransBaseUrl(settings) {
  return settings.midtransProduction ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
}

function midtransAuthHeader(settings) {
  return { Authorization: 'Basic ' + Buffer.from(settings.midtransServerKey + ':').toString('base64') };
}

async function createMidtransQris(orderId, amount, settings) {
  const parameter = {
    payment_type: 'qris',
    transaction_details: { order_id: orderId, gross_amount: amount },
    item_details: [{ id: orderId, price: amount, quantity: 1, name: 'Deposit' }],
    qris: { acquirer: 'gopay' }
  };
  const { data } = await axios.post(`${midtransBaseUrl(settings)}/v2/charge`, parameter, { headers: { ...midtransAuthHeader(settings), 'Content-Type': 'application/json' } });
  const qrUrl = data?.actions?.find(a => a.name === 'generate-qr-code')?.url;
  if (!qrUrl && !data?.qr_string) throw new Error('Gagal membuat QRIS Midtrans');
  return { trxid: data.order_id, qrisImage: qrUrl || qrImageUrl(data.qr_string) };
}

async function checkMidtransStatus(dep, settings) {
  const { data } = await axios.get(`${midtransBaseUrl(settings)}/v2/${dep.trxid}/status`, { headers: midtransAuthHeader(settings) });
  return ['settlement', 'capture'].includes(String(data?.transaction_status || '').toLowerCase());
}

const CASAKU_BASE_URL = 'https://api.casaku.id';
const KLIKQRIS_BASE_URL = 'https://klikqris.com/api';

function pickProviderStatus(payload) {
  const candidates = [payload?.data?.status, payload?.data?.data?.status, payload?.transaction?.status, payload?.status];
  const found = candidates.find(v => typeof v === 'string' && v.trim() !== '');
  return found ? found.trim().toLowerCase() : '';
}

function parseProviderAmount(value) {
  const n = Math.round(parseFloat(value));
  return isNaN(n) ? 0 : n;
}

function casakuHeaders(settings) {
  return { 'Content-Type': 'application/json', 'x-license-key': settings.casakuLicenseKey };
}

async function createCasakuQris(amount, settings) {
  const packageIds = String(settings.casakuPackageIds || '').split(',').map(v => v.trim()).filter(Boolean);
  const body = {
    qr_id: settings.casakuQrId,
    amount,
    useUniqueCode: false,
    packageIds,
    expiredInMinutes: settings.qrisExpiredMinutes || 30,
    qrType: 'dynamic',
    paymentMethod: 'qris',
    useQris: true,
    prefix: String(settings.casakuPrefix || 'CSK').slice(0, 8)
  };
  const resp = await axios.post(`${CASAKU_BASE_URL}/api/generate/v2/qris`, body, { headers: casakuHeaders(settings), timeout: 20000 });
  const data = resp.data?.data || resp.data;
  if (!data?.transactionId || !data?.qr_string) throw new Error(resp.data?.message || 'Gagal membuat QRIS Casaku');
  return { trxid: data.transactionId, qrisImage: qrImageUrl(data.qr_string), total: parseProviderAmount(data.totalAmount) };
}

async function checkCasakuStatus(dep, settings) {
  const resp = await axios.post(`${CASAKU_BASE_URL}/api/generate/check-status`, { transactionId: dep.trxid }, { headers: casakuHeaders(settings), timeout: 20000 });
  return pickProviderStatus(resp.data) === 'paid';
}

function klikqrisHeaders(settings) {
  return { 'Content-Type': 'application/json', 'x-api-key': settings.klikqrisApiKey, 'id_merchant': settings.klikqrisMerchantId };
}

async function createKlikqrisQris(orderId, amount, settings) {
  const body = {
    order_id: orderId,
    id_merchant: settings.klikqrisMerchantId,
    amount,
    keterangan: `Deposit ${orderId}`
  };
  if (settings.klikqrisCallbackUrl) body.callback_url = settings.klikqrisCallbackUrl;
  const resp = await axios.post(`${KLIKQRIS_BASE_URL}/qris/create`, body, { headers: klikqrisHeaders(settings), timeout: 20000 });
  const data = resp.data?.data;
  const qrisImage = data?.qris_image || data?.qris_url;
  if (!resp.data?.status || !qrisImage) throw new Error(resp.data?.message || 'Gagal membuat QRIS KlikQRIS');
  return { trxid: data.order_id || orderId, qrisImage, total: parseProviderAmount(data.total_amount) };
}

async function checkKlikqrisStatus(dep, settings) {
  const resp = await axios.get(`${KLIKQRIS_BASE_URL}/qris/status/${encodeURIComponent(dep.trxid)}`, { headers: klikqrisHeaders(settings), timeout: 20000 });
  return String(resp.data?.data?.status || '').toUpperCase() === 'SUCCESS';
}

// ================== SHOPEEPAY MPM ==================
const SHOPEEPAY_SANDBOX_BASE_URL = 'https://api.snap.uat.airpay.co.id';
const SHOPEEPAY_LIVE_BASE_URL = 'https://api.snap.airpay.co.id';
let shopeeAccessTokenCache = { token: '', expiresAt: 0 };

function shopeepayBaseUrl(settings) {
  return settings.shopeepayProduction ? SHOPEEPAY_LIVE_BASE_URL : SHOPEEPAY_SANDBOX_BASE_URL;
}

function shopeepayTimestamp() {
  return new Date().toISOString();
}

function shopeepaySignAccessToken(clientId, timestamp, privateKey) {
  const stringToSign = `${clientId}|${timestamp}`;
  return crypto.sign('RSA-SHA256', Buffer.from(stringToSign), privateKey).toString('base64');
}

function shopeepayBodyHash(rawBody) {
  return crypto.createHash('sha256').update(rawBody || '').digest('hex').toLowerCase();
}

function shopeepayTransactionSignature(method, endpoint, accessToken, rawBody, timestamp, clientSecret) {
  const payload = `${method}:${endpoint}:${accessToken}:${shopeepayBodyHash(rawBody)}:${timestamp}`;
  return crypto.createHmac('sha512', clientSecret).update(payload).digest('base64');
}

async function getShopeeAccessToken(settings) {
  if (!settings.shopeepayClientId || !settings.shopeepayClientSecret || !settings.shopeepayPrivateKey) {
    throw new Error('Konfigurasi ShopeePay belum lengkap. Isi Client ID, Client Secret, dan Private Key.');
  }
  if (shopeeAccessTokenCache.token && Date.now() < shopeeAccessTokenCache.expiresAt - 30_000) return shopeeAccessTokenCache.token;

  const timestamp = shopeepayTimestamp();
  const endpoint = '/v1.0/access-token/b2b';
  const body = JSON.stringify({ grantType: 'client_credentials' });
  const signature = shopeepaySignAccessToken(settings.shopeepayClientId, timestamp, settings.shopeepayPrivateKey);
  const resp = await axios.post(`${shopeepayBaseUrl(settings)}${endpoint}`, JSON.parse(body), {
    headers: {
      'Content-Type': 'application/json',
      'X-TIMESTAMP': timestamp,
      'X-CLIENT-KEY': settings.shopeepayClientId,
      'X-SIGNATURE': signature
    },
    timeout: 20000
  });
  const data = resp.data || {};
  if (!data.accessToken) throw new Error(data.responseMessage || 'Gagal mendapatkan access token ShopeePay');
  const expiresIn = parseInt(data.expiresIn) || 900;
  shopeeAccessTokenCache = { token: data.accessToken, expiresAt: Date.now() + expiresIn * 1000 };
  return data.accessToken;
}

function shopeepayHeaders(settings, endpoint, accessToken, rawBody) {
  const timestamp = shopeepayTimestamp();
  const externalId = String(Date.now()).slice(-36);
  const signature = shopeepayTransactionSignature('POST', endpoint, accessToken, rawBody, timestamp, settings.shopeepayClientSecret);
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${accessToken}`,
    'X-TIMESTAMP': timestamp,
    'X-SIGNATURE': signature,
    'X-PARTNER-ID': settings.shopeepayClientId,
    'X-EXTERNAL-ID': externalId,
    'CHANNEL-ID': settings.shopeepayChannelId || 'WEB'
  };
}

async function shopeepayRequest(endpoint, body, settings) {
  let accessToken = await getShopeeAccessToken(settings);
  const rawBody = JSON.stringify(body);
  try {
    const headers = shopeepayHeaders(settings, endpoint, accessToken, rawBody);
    return await axios.post(`${shopeepayBaseUrl(settings)}${endpoint}`, body, { headers, timeout: 20000 });
  } catch (err) {
    const code = err.response?.data?.responseCode;
    if (code === '4014701' || code === '4015101') {
      shopeeAccessTokenCache = { token: '', expiresAt: 0 };
      accessToken = await getShopeeAccessToken(settings);
      const headers = shopeepayHeaders(settings, endpoint, accessToken, rawBody);
      return axios.post(`${shopeepayBaseUrl(settings)}${endpoint}`, body, { headers, timeout: 20000 });
    }
    throw err;
  }
}

async function createShopeePayQris(orderId, amount, settings) {
  if (!settings.shopeepayClientId || !settings.shopeepayClientSecret || !settings.shopeepayMerchantId || !settings.shopeepayExternalStoreId || !settings.shopeepayPrivateKey) {
    throw new Error('Konfigurasi ShopeePay belum lengkap.');
  }
  const expiryMinutes = Math.min(Math.max(parseInt(settings.qrisExpiredMinutes) || 20, 1), 120);
  const validityPeriod = new Date(Date.now() + expiryMinutes * 60 * 1000).toISOString();
  const body = {
    partnerReferenceNo: orderId,
    amount: { value: Number(amount).toFixed(2), currency: 'IDR' },
    merchantId: settings.shopeepayMerchantId,
    validityPeriod,
    ...(settings.shopeepayTerminalId ? { terminalId: settings.shopeepayTerminalId } : {}),
    additionalInfo: {
      externalStoreId: settings.shopeepayExternalStoreId,
      convenienceFeeIndicator: '01'
    }
  };
  const resp = await shopeepayRequest('/v1.0/qr/qr-mpm-generate', body, settings);
  const data = resp.data || {};
  if (data.responseCode !== '2004700' || !data.qrContent) {
    throw new Error(data.responseMessage || `ShopeePay gagal membuat QRIS (${data.responseCode || 'unknown'})`);
  }
  return { trxid: orderId, qrisImage: qrImageUrl(data.qrContent), qrContent: data.qrContent };
}

async function checkShopeePayStatus(dep, settings) {
  const body = {
    originalPartnerReferenceNo: dep.trxid,
    merchantId: settings.shopeepayMerchantId,
    externalStoreId: settings.shopeepayExternalStoreId,
    serviceCode: '47',
    additionalInfo: { value: Number(dep.total).toFixed(2) }
  };
  const resp = await shopeepayRequest('/v1.0/qr/qr-mpm-query', body, settings);
  const data = resp.data || {};
  if (data.responseCode === '2005100' && data.amount?.value !== undefined) {
    if (parseProviderAmount(data.amount.value) !== Number(dep.total)) return false;
  }
  return data.responseCode === '2005100' && String(data.latestTransactionStatus) === '00';
}

function verifyShopeePayCallback(req, settings) {
  if (!settings.shopeepayPublicKey) return false;
  const signature = req.get('X-SIGNATURE');
  const timestamp = req.get('X-TIMESTAMP');
  if (!signature || !timestamp || !req.rawBody) return false;
  const callbackUrl = `${req.protocol}://${req.get('host')}${req.originalUrl.split('?')[0]}`;
  const payload = `POST:${callbackUrl}:${shopeepayBodyHash(req.rawBody)}:${timestamp}`;
  try {
    return crypto.verify('RSA-SHA256', Buffer.from(payload), settings.shopeepayPublicKey, Buffer.from(signature, 'base64'));
  } catch (_) {
    return false;
  }
}

app.post('/api/shopeepay/notify', async (req, res) => {
  try {
    const settings = await getSettings();
    if (!verifyShopeePayCallback(req, settings)) return res.status(401).json({ responseCode: '4015600', responseMessage: 'Invalid signature' });

    const body = req.body || {};
    const partnerRef = String(body.originalPartnerReferenceNo || '').trim();
    const amount = parseProviderAmount(body.amount?.value);
    if (!partnerRef || body.amount?.currency !== 'IDR') return res.status(400).json({ responseCode: '4005600', responseMessage: 'Invalid callback data' });

    const dep = await Transaction.findOne({ type: 'deposit', gateway: 'shopeepay', trxid: partnerRef });
    if (dep && amount !== Number(dep.total)) return res.status(400).json({ responseCode: '4005600', responseMessage: 'Amount mismatch' });
    if (dep && String(body.latestTransactionStatus) === '00' && dep.status === 'pending') await markDepositPaid(dep, settings, { h2hRefId: body.originalReferenceNo || partnerRef });

    return res.json({ responseCode: '2005600', responseMessage: 'Successful' });
  } catch (err) {
    console.error('ShopeePay callback error:', err.response?.data || err.message);
    return res.status(500).json({ responseCode: '5005600', responseMessage: 'Internal server error' });
  }
});

// ================== GOPAY TOKEN REFRESH & RETRY ==================
let refreshingPromise = null;

async function refreshGopayToken() {
  const settings = await getSettings();
  if (!settings.gopayRefreshToken) {
    const err = new Error('Refresh token tidak tersedia. Harap isi di /pengaturan (bot).');
    if (botManager) botManager.notifyError('refreshGopayToken', err.message);
    throw err;
  }
  const gopayBase = settings.gopayDomain || 'gomerch.vercel.app';
  const refreshUrl = `https://${gopayBase}/auth/refresh/token?refresh_token=${encodeURIComponent(settings.gopayRefreshToken)}`;
  try {
    const resp = await axios.get(refreshUrl);
    const res = resp.data;
    if (!res.success) {
      const err = new Error(res.error || 'Gagal refresh token');
      if (botManager) botManager.notifyError('/auth/refresh/token', err.message);
      throw err;
    }
    const newToken = res.data.access_token;
    const newRefreshToken = res.data.refresh_token;
    const updateFields = { gopayToken: newToken };
    if (newRefreshToken) updateFields.gopayRefreshToken = newRefreshToken;
    await Setting.updateOne({}, updateFields);
    console.log('✅ Gopay token berhasil diperbarui');
    return newToken;
  } catch (err) {
    console.error('❌ Gagal refresh Gopay token:', err.response?.data || err.message);
    if (botManager) botManager.notifyError('/auth/refresh/token', err.response?.data?.error || err.message);
    throw new Error('Gagal memperbarui token Gopay. Refresh token mungkin sudah kadaluarsa.');
  }
}

async function callGopayApiWithRetry(url, options = {}, maxRetries = 1) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await axios({ url, ...options });
      return response.data;
    } catch (err) {
      const isTokenError =
        (err.response && err.response.status === 401) ||
        (err.response?.data?.error &&
          (typeof err.response.data.error === 'string'
            ? /Expired token/i.test(err.response.data.error)
            : /Expired token/i.test(err.response.data.error?.message || '')));
      if (isTokenError && attempt < maxRetries) {
        console.log('🔄 Token expired, mencoba refresh...');
        if (!refreshingPromise) {
          refreshingPromise = refreshGopayToken().finally(() => { refreshingPromise = null; });
        }
        await refreshingPromise;
        const settings = await getSettings();
        if (url.includes('token=')) url = url.replace(/token=[^&]*/, `token=${encodeURIComponent(settings.gopayToken)}`);
        continue;
      }
      lastError = err;
      break;
    }
  }
  if (lastError && botManager) botManager.notifyError(url, lastError.response?.data?.error || lastError.message);
  throw lastError;
}

// ================== BOT MANAGER CLASS ==================
const { renderReceipt } = require('./lib/receipt');
const richLayer = require('./lib/rich');
const SITE_URL = process.env.SITE_URL || 'https://paizeepay.my.id';

const LINE_BREAK = `
`;

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatRupiah(value) {
  return `Rp ${Number(value || 0).toLocaleString('id-ID')}`;
}

function parseChannelTarget(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^-\d{5,}$/.test(value)) return value;
  let name = value;
  const link = value.match(/^(?:https?:\/\/)?(?:t|telegram)\.me\/(.+)$/i);
  if (link) {
    const part = link[1].split(/[?#]/)[0].replace(/\/+$/, '');
    if (part.startsWith('+') || /^joinchat/i.test(part)) return null;
    if (/^c\//i.test(part)) {
      const id = part.split('/')[1];
      return /^\d+$/.test(id) ? `-100${id}` : null;
    }
    name = part.split('/')[0];
  }
  name = name.replace(/^@/, '');
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(name) ? `@${name}` : null;
}

class BotManager {
  constructor(models) {
    this.models = models;
    this.bot = null;
    this.running = false;
    this.settings = null;
  }

  async init() {
    this.settings = await this.models.Setting.findOne();
  }

  async updateSettings(newSettings) {
    this.settings = newSettings;
    await this.manageBot();
  }

  // Kredensial bot: HANYA dari .env (TELEGRAM_BOT_TOKEN & TELEGRAM_OWNER_ID).
  botCreds() {
    const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const ownerId = String(process.env.TELEGRAM_OWNER_ID || '').trim();
    return { token, ownerId, enabled: !!token && !!ownerId };
  }

  async manageBot() {
    if (!this.settings) return;
    const { token, ownerId, enabled } = this.botCreds();
    if (enabled && token && ownerId) {
      if (!this.running) {
        await this.startBot(token, ownerId);
      } else if (this.bot && (this.bot.telegram.token !== token || String(this.ownerId) !== String(ownerId))) {
        await this.stopBot();
        await this.startBot(token, ownerId);
      }
    } else {
      if (this.running) await this.stopBot();
    }
  }

  async restartBot() {
    if (!this.settings) throw new Error('Settings belum dimuat.');
    const { token, ownerId } = this.botCreds();
    if (!token || !ownerId) throw new Error('Token Bot atau Owner ID belum diisi. Isi TELEGRAM_BOT_TOKEN dan TELEGRAM_OWNER_ID di .env.');
    await this.stopBot();
    await this.startBot(token, ownerId);
  }

  async startBot(token, ownerId) {
    this.bot = new Telegraf(token);
    this.ownerId = ownerId;
    // Semua pesan bot (reply/edit/kirim) otomatis jadi Rich Message, tombol ikut di dalam pesan
    this.rich = richLayer.install(this.bot.telegram, { brand: () => `${(this.settings && this.settings.name) || 'Payment'} Payment Gateway` });
    this.receiptCache = new Map();
    this.receiptFileIds = new Map();

    this.bot.command('stats', async (ctx) => {
      const stats = await computeStats();
      const pendingManual = await this.models.Transaction.countDocuments({
        type: 'withdraw',
        instant: false,
        status: 'pending'
      });
      const isOwner = ctx.from.id.toString() === this.ownerId.toString();
      const msg =
        `📊 *Statistik Keuangan ${this.settings.name}*\n` +
        `_- Total Deposit:_ Rp ${stats.totalDepositAmount.toLocaleString('id-ID')}\n` +
        (isOwner
          ? `_- Total Fee Deposit:_ Rp ${stats.totalDepositFee.toLocaleString('id-ID')}\n`
          : "") +
        `_- Total Withdraw:_ Rp ${stats.totalWithdrawAmount.toLocaleString('id-ID')}\n` +
        (isOwner
          ? `_- Total Fee Withdraw:_ Rp ${stats.totalWithdrawFee.toLocaleString('id-ID')}\n`
          : "") +
        `_- Total Pengguna:_ ${stats.totalUsers}\n` +
        `_- Total Transaksi:_ ${stats.totalTransactions}\n` +
        `_- Total Saldo User:_ Rp ${stats.totalUserBalance.toLocaleString('id-ID')}\n` +
        `_- Request Withdraw:_ ${pendingManual} permintaan`;
      ctx.replyWithMarkdown(msg);
    });

    this.bot.command('menu', async (ctx) => {
      const siteUrl = this.settings?.siteUrl || 'https://paizeepay.my.id';
      const csUrl = this.settings?.contactDeveloper || 'https://t.me/paizee404';
      const keyboard = [
        [{ text: '📊 Statistik', callback_data: 'stats' }, { text: '💾 Backup Script', callback_data: 'backup' }],
        [{ text: `🌐 Buka Web ${this.settings.name}`, url: siteUrl }, { text: '💬 Hubungi CS', url: csUrl }]
      ];
      if (ctx.from.id.toString() === this.ownerId.toString()) {
        keyboard.unshift([{ text: '⚙️ Pengaturan Bot', callback_data: 'st:home' }]);
      }
      const nama = ctx.from?.first_name ? ` ${ctx.from.first_name}` : '';
      await ctx.reply(`👋 <b>Halo${escapeHtml(nama)}!</b>\nSaya adalah bot notifikasi <b>${escapeHtml(this.settings.name)}</b>.\n\nSilakan pilih menu di bawah:`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard }
      });
    });

    this.bot.command('sendpesan', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) {
        return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      }
      const chatId = this.getChannelChatId();
      if (!chatId) return ctx.reply('❌ Channel Telegram belum diatur atau formatnya tidak valid di /pengaturan (bot).');

      let messageText = '';
      let photoFileId = null;
      if (ctx.message?.reply_to_message?.photo) {
        const photo = ctx.message.reply_to_message.photo;
        const fil = photo[photo.length - 1];
        photoFileId = fil.file_id;
        messageText = ctx.message.text || '';
      } else {
        messageText = ctx.message.text || '';
      }
      messageText = messageText.replace(/^\/sendpesan(@\w+)?\s*/, '');

      let customUrl = null;
      if (messageText.includes('|')) {
        const parts = messageText.split('|');
        messageText = parts[0].trim();
        const rawUrl = parts.slice(1).join('|').trim();
        if (rawUrl) customUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
      } else {
        messageText = messageText.trim();
      }

      if (!messageText && !photoFileId) {
        return ctx.reply('ℹ️ Format penggunaan:\n/sendpesan <teks pesan>\n/sendpesan <teks>|<url>\n\nContoh:\n/sendpesan Promo spesial\n/sendpesan Diskon besar|https://s.id/promo\n\nBisa juga reply foto dengan caption /sendpesan ...');
      }

      const sendOptions = {};
      if (customUrl) {
        sendOptions.reply_markup = {
          inline_keyboard: [[{ text: '🌐 Website Nevapedia', url: SITE_URL }]]
        };
      }

      try {
        if (photoFileId) {
          await ctx.telegram.sendPhoto(chatId, photoFileId, { caption: messageText, ...sendOptions, parse_mode: 'Markdown' });
        } else {
          await ctx.telegram.sendMessage(chatId, messageText, sendOptions);
        }
        await ctx.reply('✅ Pesan berhasil dikirim ke channel.');
      } catch (err) {
        console.error('Gagal kirim pesan ke channel:', err);
        ctx.reply('❌ Gagal mengirim pesan ke channel: ' + err.message);
        this.notifyError('/sendpesan', err.message);
      }
    });

    this.bot.command('backup', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      this.createBackup(ctx);
    });

    this.bot.action('backup', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) { await ctx.answerCbQuery('⚠️ Hanya owner.'); return; }
      await ctx.answerCbQuery();
      this.createBackup(ctx);
    });

    this.bot.action('stats', async (ctx) => {
      await ctx.answerCbQuery();
      const stats = await computeStats();
      const pendingManual = await this.models.Transaction.countDocuments({
        type: 'withdraw',
        instant: false,
        status: 'pending'
      });
      const isOwner = ctx.from.id.toString() === this.ownerId.toString();
      const msg =
        `📊 *Statistik Keuangan ${this.settings.name}*\n` +
        `_- Total Deposit:_ Rp ${stats.totalDepositAmount.toLocaleString('id-ID')}\n` +
        (isOwner
          ? `_- Total Fee Deposit:_ Rp ${stats.totalDepositFee.toLocaleString('id-ID')}\n`
          : "") +
        `_- Total Withdraw:_ Rp ${stats.totalWithdrawAmount.toLocaleString('id-ID')}\n` +
        (isOwner
          ? `_- Total Fee Withdraw:_ Rp ${stats.totalWithdrawFee.toLocaleString('id-ID')}\n`
          : "") +
        `_- Total Pengguna:_ ${stats.totalUsers}\n` +
        `_- Total Transaksi:_ ${stats.totalTransactions}\n` +
        `_- Total Saldo User:_ Rp ${stats.totalUserBalance.toLocaleString('id-ID')}\n` +
        `_- Request Withdraw:_ ${pendingManual} permintaan`;
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    });

    this.bot.command('blocklist', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      const view = this.buildBlocklistView();
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
    });

    this.bot.command('unblock', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      const target = ctx.message.text.trim().split(/\s+/)[1];
      if (!target) return ctx.reply('ℹ️ Format: /unblock &lt;ip&gt;', { parse_mode: 'HTML' });
      const done = await ipGuard.unblock(target);
      const shown = escapeHtml(ipGuard.normalizeIp(target));
      await ctx.reply(done ? `✅ Blokir <code>${shown}</code> sudah dibuka.` : `ℹ️ <code>${shown}</code> tidak ada di daftar blokir.`, { parse_mode: 'HTML' });
    });

    this.bot.command('block', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      const [, target, ...rest] = ctx.message.text.trim().split(/\s+/);
      if (!target) return ctx.reply('ℹ️ Format: /block &lt;ip&gt; [alasan]', { parse_mode: 'HTML' });
      const entry = ipGuard.blockManual(target, rest.join(' '));
      if (!entry) return ctx.reply('❌ IP tidak valid. Contoh: /block 1.2.3.4 spam');
      await ctx.reply(`🚫 <code>${escapeHtml(entry.ip)}</code> diblokir permanen.`, { parse_mode: 'HTML' });
    });

    this.bot.command('testchannel', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
      return this.runTestChannel(ctx);
    });

    this.bot.action('blocklist', async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.answerCbQuery('⚠️ Hanya owner.');
      await ctx.answerCbQuery();
      const view = this.buildBlocklistView();
      try {
        await ctx.editMessageText(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      } catch (e) {
        console.error('Refresh daftar blokir:', e.message);
      }
    });

    this.bot.action(/^unblock_(.+)$/, async (ctx) => {
      if (ctx.from.id.toString() !== this.ownerId.toString()) return ctx.answerCbQuery('⚠️ Hanya owner.');
      const done = await ipGuard.unblock(ctx.match[1]);
      await ctx.answerCbQuery(done ? '✅ Blokir dibuka' : 'ℹ️ IP sudah tidak diblokir');
      const view = this.buildBlocklistView();
      try {
        await ctx.editMessageText(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      } catch (e) {
        console.error('Update daftar blokir:', e.message);
      }
    });

    registerBotSettings(this.bot, {
      models: this.models,
      getSettings: () => getSettings(),
      getOwnerId: () => this.ownerId,
      onSaved: async (fresh) => { await this.updateSettings(fresh); startChecker(); },
      escapeHtml,
      parseChannelTarget,
      cleanSocialUrl,
      uploadsDir,
      restartBot: () => this.restartBot(),
      testChannel: (ctx) => this.runTestChannel(ctx),
      siteName: this.settings.name
    });

    this.bot.on('callback_query', async (ctx) => {
      const ownerId = this.ownerId.toString();
      if (ctx.from.id.toString() !== ownerId) return;
      const data = ctx.callbackQuery.data;
      if (data.startsWith('approve_')) {
        const wdId = data.split('_')[1];
        await this.approveWithdrawal(ctx, wdId);
      } else if (data.startsWith('reject_')) {
        const wdId = data.split('_')[1];
        await this.showRejectReasons(ctx, wdId);
      } else if (data.startsWith('rejectReason_')) {
        const [, wdId, reasonIndex] = data.split('_');
        const reasons = ['Data Ewallet Tidak Valid', 'Nama Akun Tidak Valid', 'Metode Penarikan Tidak Valid'];
        const reason = reasons[parseInt(reasonIndex)] || 'Alasan tidak diketahui';
        await this.rejectWithdrawal(ctx, wdId, reason);
      } else if (data.startsWith('cancelReject_')) {
        const wdId = data.split('_')[1];
        const keyboard = { inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve_${wdId}` }, { text: '❌ Reject', callback_data: `reject_${wdId}` }]] };
        try { await this.swapWithdrawKeyboard(ctx, keyboard, wdId); } catch (e) { console.error(e); this.notifyError('/callback_query (cancelReject)', e.message); }
      }
      ctx.answerCbQuery();
    });

    this.bot.catch((err) => {
      console.error('Bot error:', err);
      this.notifyError('Bot Generic Error', err.message);
    });

    try {
      const me = await this.bot.telegram.getMe();
      this.botUsername = me && me.username ? me.username : '';
      this.running = true;
      const instance = this.bot;
      if (ON_VERCEL) { await serverless.setWebhook(this.bot); return; }
      this.bot.launch().catch((e) => {
        console.error('❌ Bot Telegram berhenti:', e.message);
        if (this.bot === instance) this.running = false;
      });
      console.log('✅ Bot Telegram berjalan');
      const baseCommands = [
        { command: "menu", description: "Menu Utama" },
        { command: "stats", description: "Statistik" },
        { command: "backup", description: "Backup Script" }
      ];
      try {
        await this.bot.telegram.setMyCommands(baseCommands);
        await this.bot.telegram.setMyCommands([
          ...baseCommands,
          { command: "blocklist", description: "Daftar IP diblokir" },
          { command: "block", description: "Blokir IP manual" },
          { command: "unblock", description: "Buka blokir IP" },
          { command: "testchannel", description: "Tes notifikasi channel" },
          { command: "pengaturan", description: "Pengaturan admin" }
        ], { scope: { type: 'chat', chat_id: Number(this.ownerId) } });
      } catch (e) {
        console.error('Gagal mengatur daftar perintah bot:', e.message);
      }
      try {
        await this.bot.telegram.sendMessage(this.ownerId,
          `✅ <b>BOT BERHASIL TERSAMBUNG</b>\n\n` +
          `🤖 <b>Nama</b>: ${escapeHtml(this.settings?.name || 'Bot')}\n` +
          `🕐 <b>Waktu</b>: ${this.formatTime()}\n\n` +
          `<i>Bot siap mengirim notifikasi. Ketik /menu untuk melihat daftar perintah.</i>`,
          { parse_mode: 'HTML' }
        );
      } catch (e) {
        console.error('Gagal kirim notifikasi tersambung:', e.message);
      }
    } catch (e) {
      console.error('❌ Gagal menjalankan bot:', e.message);
      this.running = false;
    }
  }

  async stopBot() {
    if (this.bot) {
      if (!ON_VERCEL) this.bot.stop();
      this.bot = null;
      this.running = false;
      console.log('⏹️ Bot Telegram dihentikan');
    }
  }

  async runTestChannel(ctx) {
    const chatId = this.getChannelChatId();
    if (!chatId) return ctx.reply('❌ Channel Telegram belum diatur atau formatnya tidak valid. Isi lewat /pengaturan → Bot & Channel dengan @username channel atau ID channel (-100xxxxxxxxxx).');
    try {
      await ctx.telegram.sendMessage(chatId, `✅ <b>Tes Notifikasi Channel</b>

Bot ${escapeHtml(this.settings.name)} terhubung ke channel ini.`, { parse_mode: 'HTML' });
      await ctx.reply(`✅ Pesan tes berhasil dikirim ke ${chatId}`);
    } catch (e) {
      await ctx.reply(`❌ Gagal kirim ke ${escapeHtml(chatId)}: ${escapeHtml(this.describeChannelError(e, chatId))}`, { parse_mode: 'HTML' });
    }
  }

  isRunning() { return this.running; }

  getChannelChatId() {
    const own = String(this.settings?.telegramChannelId || '').trim();
    if (own) return parseChannelTarget(own);
    return parseChannelTarget(this.settings?.channelInformation);
  }

  describeChannelError(e, chatId) {
    const message = String(e?.description || e?.message || 'Unknown error');
    if (/chat not found/i.test(message)) return `Channel ${chatId} tidak ditemukan. Cek @username atau ID channel di /pengaturan.`;
    if (/not enough rights|administrator|forbidden|kicked|blocked/i.test(message)) return `Bot belum jadi admin di channel ${chatId} atau tidak punya izin kirim pesan.`;
    if (/can't parse entities/i.test(message)) return `Format pesan ditolak Telegram: ${message}`;
    return message;
  }

  async reportChannelFailure(reason) {
    const now = Date.now();
    if (this.lastChannelAlert && now - this.lastChannelAlert < 30 * 60 * 1000) return;
    this.lastChannelAlert = now;
    if (!this.running || !this.bot || !this.ownerId) return;
    try {
      await this.bot.telegram.sendMessage(this.ownerId, `⚠️ <b>Notifikasi Channel Gagal</b>

${escapeHtml(reason)}

<i>Cek dengan /testchannel setelah diperbaiki.</i>`, { parse_mode: 'HTML' });
    } catch (e) {
      console.error('Gagal kirim laporan channel ke owner:', e.message);
    }
  }

  async sendToChannel(text, extra = {}) {
    if (!this.running || !this.bot) return false;
    const chatId = this.getChannelChatId();
    if (!chatId) {
      this.reportChannelFailure('Channel Telegram belum diatur atau formatnya tidak valid. Isi lewat /pengaturan → Bot & Channel dengan @username channel atau ID channel (-100xxxxxxxxxx).');
      return false;
    }
    const options = {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '🌐 Website', url: SITE_URL }]] },
      ...extra
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.bot.telegram.sendMessage(chatId, text, options);
        return true;
      } catch (e) {
        const wait = e?.response?.parameters?.retry_after;
        if (wait && attempt === 0 && wait <= 30) {
          await new Promise(resolve => setTimeout(resolve, wait * 1000 + 200));
          continue;
        }
        console.error('Gagal kirim ke channel:', e.message);
        this.reportChannelFailure(this.describeChannelError(e, chatId));
        return false;
      }
    }
    return false;
  }

  sensorAccount(num) {
    if (!num) return 'XXXXXX';
    const str = String(num);
    if (str.length <= 6) return 'XXXXXX';
    return str.slice(0, -6) + 'XXXXXX';
  }

  formatTime(date = new Date()) {
    return date.toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).replace(/\./g, ':');
  }

  brandHeader() {
    return `🌐 <b>${escapeHtml(this.settings.name)} | Payment Gateway</b>`;
  }

  // Waktu format "HH:MM, DD/MM/YY" (WIB) untuk tabel notif deposit
  formatDepositTime(date = new Date()) {
    const parts = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(date).reduce((a, p) => (a[p.type] = p.value, a), {});
    return `${parts.hour}:${parts.minute}, ${parts.day}/${parts.month}/${parts.year}`;
  }

  // Waktu format "DD/MM/YYYY, HH:MM:SS WIB" untuk tabel notif deposit
  formatDepositTimeFull(date = new Date()) {
    const p = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {});
    return `${p.day}/${p.month}/${p.year}, ${p.hour}:${p.minute}:${p.second} WIB`;
  }

  // Waktu untuk log: expired memakai waktu kedaluwarsa, lainnya waktu sekarang
  depositTimeFor(transaction, status) {
    if (status === 'expired' && transaction.expiredAt) {
      const d = new Date(transaction.expiredAt);
      if (!isNaN(d)) return this.formatDepositTimeFull(d);
    }
    return this.formatDepositTimeFull();
  }

  // Baris data notif deposit. status: 'paid' | 'cancelled' | 'expired'
  buildDepositRows(transaction, user, status) {
    const ok = status === 'paid';
    const via = String(transaction.paymentMethod || transaction.method || transaction.gateway || 'QRIS');
    const rows = [
      ['👤 User', String(user.username)],
      ['🧾 Id transaksi', String(transaction._id)],
      [ok ? '💵 Masuk' : '💵 Nominal', formatRupiah(transaction.amount)],
      ['💸 Fee', formatRupiah(transaction.fee)],
      ['💳 Total QRIS', formatRupiah(transaction.total)],
      ['📦 Via', via]
    ];
    if (ok) rows.push(['💰 Saldo', formatRupiah(user.balance)]);
    else rows.push(['📊 Status', status === 'expired' ? 'EXPIRED' : 'CANCELED']);
    rows.push(['📅 Waktu', this.depositTimeFor(transaction, status)]);
    return rows;
  }

  // Rich Message berbasis blocks: foto struk, judul, garis, tabel, tombol, footer
  // (urutan sama dengan log channel: Photo > heading > Table > tombol > footer)
  buildDepositBlocks(transaction, user, status = 'paid', media = null) {
    const ok = status === 'paid';
    const title = ok ? '💰 DEPOSIT BERHASIL' : (status === 'expired' ? '⏰ DEPOSIT EXPIRED' : '❌ DEPOSIT DIBATALKAN');
    const siteUrl = this.settings?.siteUrl || SITE_URL;
    const name = String(this.settings?.name || 'Payment');
    const blocks = [];
    if (media) blocks.push({ type: 'photo', photo: { type: 'photo', media } });
    blocks.push(
      { type: 'heading', size: 2, text: title },
      { type: 'divider' },
      {
        type: 'table',
        is_bordered: true,
        cells: this.buildDepositRows(transaction, user, status).map(([label, value]) => [
          { align: 'left', valign: 'middle', is_header: true, text: String(label) },
          { align: 'right', valign: 'middle', text: String(value) }
        ])
      },
      { type: 'buttons', buttons: [{ text: '💳 PAYMENT GATEWAY', style: 'link', url: siteUrl }] },
      { type: 'footer', text: `${name} Payment Gateway` }
    );
    return blocks;
  }

  // Buat gambar struk (di-cache sebentar agar owner + channel memakai file yang sama)
  buildReceipt(transaction, user, status) {
    const key = `${transaction._id}:${status}`;
    if (this.receiptCache.has(key)) return this.receiptCache.get(key);
    const job = (async () => {
      try {
        const file = await renderReceipt({
          ok: status === 'paid',
          expired: status === 'expired',
          id: String(transaction._id),
          user: String(user.username),
          amount: formatRupiah(transaction.amount),
          fee: formatRupiah(transaction.fee),
          total: formatRupiah(transaction.total),
          via: String(transaction.paymentMethod || transaction.method || transaction.gateway || 'QRIS'),
          balance: formatRupiah(user.balance),
          time: this.depositTimeFor(transaction, status)
        });
        if (!file) return null;
        return { file, url: `${SITE_URL.replace(/\/+$/, '')}/receipts/${file}`, path: path.join(WRITE_DIR, 'receipts', file) };
      } catch (e) {
        console.error('Gagal buat gambar struk:', e.message);
        return null;
      }
    })();
    this.receiptCache.set(key, job);
    setTimeout(() => this.receiptCache.delete(key), 5 * 60 * 1000).unref?.();
    return job;
  }

  // Sumber foto untuk block photo: file_id (upload sekali ke owner lalu dihapus) -> URL publik
  async receiptMediaCandidates(rc) {
    const out = [];
    let fileId = this.receiptFileIds.get(rc.file);
    if (!fileId && this.ownerId) {
      try {
        const sent = await this.bot.telegram.sendPhoto(this.ownerId, { source: fs.readFileSync(rc.path), filename: rc.file }, { disable_notification: true, noRich: true });
        const photos = sent && sent.photo;
        fileId = Array.isArray(photos) && photos.length ? photos[photos.length - 1].file_id : null;
        if (sent && sent.message_id) await this.bot.telegram.deleteMessage(this.ownerId, sent.message_id).catch(() => {});
        if (fileId) this.receiptFileIds.set(rc.file, fileId);
      } catch (e) {
        console.error('Upload struk untuk file_id gagal, pakai URL:', e.message);
      }
    }
    if (fileId) out.push(fileId);
    out.push(rc.url);
    return out;
  }

  // Fallback teks biasa (HTML klasik) bila rich message ditolak
  buildDepositText(transaction, user, status = 'paid') {
    const ok = status === 'paid';
    const rows = this.buildDepositRows(transaction, user, status)
      .map(([k, v]) => `${escapeHtml(k)}: <b>${escapeHtml(v)}</b>`).join('\n');
    const head = ok ? '💰 <b>DEPOSIT BERHASIL</b>' : (status === 'expired' ? '⏰ <b>DEPOSIT EXPIRED</b>' : '❌ <b>DEPOSIT DIBATALKAN</b>');
    return `${head}\n\n${rows}`;
  }

  // Kirim log deposit sebagai Rich Message. Fallback: tanpa foto -> teks biasa
  async sendDepositRich(chatId, transaction, user, status = 'paid') {
    const rc = await this.buildReceipt(transaction, user, status);
    const medias = rc ? await this.receiptMediaCandidates(rc) : [];
    for (const media of [...medias, null]) {
      try {
        const sent = await this.rich.sendRichBlocks(chatId, this.buildDepositBlocks(transaction, user, status, media));
        return sent || true;
      } catch (e) {
        console.error(`Rich deposit gagal${media ? ' (dengan foto)' : ''}:`, e.message);
      }
    }
    const sentText = await this.bot.telegram.sendMessage(chatId, this.buildDepositText(transaction, user, status), { parse_mode: 'HTML', reply_markup: this.buildResultKeyboard(), noRich: true });
    return sentText || true;
  }

  // Satu tombol: 💳 PAYMENT GATEWAY
  buildResultKeyboard() {
    const siteUrl = this.settings?.siteUrl || SITE_URL;
    return { inline_keyboard: [[{ text: '💳 PAYMENT GATEWAY', url: siteUrl }]] };
  }

  // Tombol: biru (primary) WEBSITE, merah (danger) CS — Telegram Bot API 9.4+
  buildDepositKeyboard() {
    const siteName = this.settings?.name || 'Situs';
    const siteUrl = this.settings?.siteUrl || 'https://paizeepay.my.id';
    const csUrl = this.settings?.contactDeveloper || 'https://t.me/paizee404';
    return {
      inline_keyboard: [[
        { text: `🌐 ${siteName}`, url: siteUrl, style: 'primary' },
        { text: '💬 Hubungi CS', url: csUrl, style: 'danger' }
      ]]
    };
  }

  async notifyDeposit(transaction, user) {
    const userFull = await User.findById(user._id).lean();
    sendWebhook(userFull, 'deposit.paid', { invoice_id: transaction._id, amount: transaction.amount, fee: transaction.fee, total: transaction.total, status: 'paid', balance_after: transaction.balanceAfter || user.balance });
    if (!this.running || !this.bot || !this.settings) return;
    // Log deposit hanya ke channel, tidak ke owner
    this.notifyDepositToChannel(transaction, user);
  }

  async notifyDepositToChannel(transaction, user) {
    if (!this.running || !this.bot) return false;
    const chatId = this.getChannelChatId();
    if (!chatId) {
      this.reportChannelFailure('Channel Telegram belum diatur atau formatnya tidak valid. Isi lewat /pengaturan → Bot & Channel dengan @username channel atau ID channel (-100xxxxxxxxxx).');
      return false;
    }
    try {
      const sent = await this.sendDepositRich(chatId, transaction, user, 'paid');
      // Deposit berhasil otomatis di-pin di channel DENGAN notifikasi ke semua subscriber (butuh izin admin "Pin Messages")
      if (sent && sent.message_id != null) {
        try {
          await this.bot.telegram.pinChatMessage(chatId, sent.message_id, { disable_notification: false });
        } catch (pinErr) {
          console.error('Gagal pin deposit di channel:', pinErr.message);
        }
      }
      return sent;
    } catch (e) {
      console.error('Gagal kirim notif deposit ke channel:', e.message);
      this.reportChannelFailure(this.describeChannelError(e, chatId));
      return false;
    }
  }

  // Notifikasi deposit dibatalkan — hanya ke channel. status: 'cancelled' | 'expired'
  async notifyDepositCancelled(transaction, user, status = 'cancelled') {
    if (!this.running || !this.bot || !this.settings) return;
    const ch = this.getChannelChatId();
    if (!ch) {
      this.reportChannelFailure('Channel Telegram belum diatur atau formatnya tidak valid. Isi lewat /pengaturan → Bot & Channel dengan @username channel atau ID channel (-100xxxxxxxxxx).');
      return;
    }
    try { await this.sendDepositRich(ch, transaction, user, status); }
    catch (e) { console.error('Notif deposit batal gagal:', e.message); }
  }

  buildWithdrawRequestHtml(transaction, user) {
    return `${this.brandHeader()}\n\n` +
      `🏧 <b>PERMINTAAN WITHDRAW BARU</b>\n\n` +
      `🆔 <b>ID</b>: <code>${escapeHtml(String(transaction._id))}</code>\n` +
      `👤 <b>User</b>: ${escapeHtml(user.username)}\n` +
      `💳 <b>Metode</b>: ${escapeHtml(transaction.method)}\n` +
      `🏦 <b>No. Rekening</b>: <code>${escapeHtml(transaction.accountNumber)}</code>\n` +
      `👁 <b>Nama Ewallet</b>: ${escapeHtml(transaction.accountName || '-')}\n` +
      `💰 <b>Jumlah</b>: ${formatRupiah(transaction.amount)}\n` +
      `🧾 <b>Biaya</b>: ${formatRupiah(transaction.fee)}\n` +
      `💼 <b>Saldo Akhir</b>: ${formatRupiah(user.balance)}\n\n` +
      `<i>⏰ ${this.formatTime()}</i>`;
  }

  async notifyWithdrawRequest(transaction, user) {
    if (!this.running || !this.bot || !this.ownerId) return;
    const text = this.buildWithdrawRequestHtml(transaction, user);
    const keyboard = {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: `approve_${transaction._id}`, style: 'success' },
        { text: '❌ Reject', callback_data: `reject_${transaction._id}`, style: 'danger' }
      ]]
    };
    try {
      const message = await this.bot.telegram.sendMessage(this.ownerId, text, { reply_markup: keyboard, parse_mode: 'HTML' });
      await this.bot.telegram.pinChatMessage(this.ownerId, message.message_id, { disable_notification: true });
    } catch (e) {
      console.error('Notif withdraw gagal:', e.message);
    }
  }

  async notifyInstantWithdraw(transaction, user, failed = false, reason = '') {
    const userFull = await User.findById(user._id).lean();
    if (failed) {
      sendWebhook(userFull, 'withdraw.rejected', { withdraw_id: transaction._id, amount: transaction.amount, fee: transaction.fee, method: transaction.method, reason, status: 'rejected', balance_after: transaction.balanceAfter || user.balance });
    } else {
      sendWebhook(userFull, 'withdraw.success', { withdraw_id: transaction._id, amount: transaction.amount, fee: transaction.fee, method: transaction.method, destination: transaction.destination || transaction.accountNumber, status: 'success', balance_after: transaction.balanceAfter || user.balance });
    }
    if (!this.running || !this.bot || !this.settings) return;
    // Log withdraw hanya ke channel, tidak ke owner
    if (!failed) {
      // Sukses -> Rich Message
      await this.notifyWithdrawSuccessToChannel(transaction, userFull || user);
      return;
    }
    const ch = this.getChannelChatId();
    if (ch) {
      const alasanLine = reason ? `\n⚠️ <b>Alasan</b>: ${escapeHtml(reason)}` : '';
      const text = `${this.brandHeader()}\n\n` +
        `❌ <b>WITHDRAW GAGAL</b>\n\n` +
        `🆔 <b>ID</b>: <code>${escapeHtml(String(transaction._id))}</code>\n` +
        `👤 <b>User</b>: ${escapeHtml(user.username)}\n` +
        `💳 <b>Metode</b>: ${escapeHtml(transaction.method)}\n` +
        `🏦 <b>No. Rekening</b>: <code>${escapeHtml(this.sensorAccount(transaction.destination || transaction.accountNumber))}</code>\n` +
        `👁 <b>Nama Ewallet</b>: ${escapeHtml(transaction.accountName || '-')}\n` +
        `💰 <b>Jumlah</b>: ${formatRupiah(transaction.amount)}\n` +
        `🧾 <b>Biaya</b>: ${formatRupiah(transaction.fee)}\n` +
        `💼 <b>Saldo Akhir</b>: ${formatRupiah(user.balance)}${alasanLine}\n\n` +
        `<i>⏰ ${this.formatTime()}</i>`;
      try {
        await this.bot.telegram.sendMessage(ch, text, { parse_mode: 'HTML' });
      } catch (e) {
        console.error('Notif withdraw gagal ke channel:', e.message);
        this.reportChannelFailure(this.describeChannelError(e, ch));
      }
    }
  }

  // Samarkan nomor tujuan: 4 digit awal + bintang + 2 digit akhir (contoh 0895********63)
  maskWithdrawNumber(num) {
    const str = String(num || '').replace(/\s+/g, '');
    if (!str) return '-';
    if (str.length <= 6) return str[0] + '*'.repeat(Math.max(0, str.length - 1));
    return str.slice(0, 4) + '*'.repeat(str.length - 6) + str.slice(-2);
  }

  // Baris tabel log withdraw sukses
  buildWithdrawRows(transaction, user) {
    return [
      ['👤 User', String(user.username)],
      ['💸 Nominal', formatRupiah(transaction.amount)],
      ['💸 Fee', formatRupiah(transaction.fee)],
      ['🏦 Operator', String(transaction.method || '-')],
      ['📱 Nomor', this.maskWithdrawNumber(transaction.destination || transaction.accountNumber)],
      ['📊 Status', 'SUCCESS'],
      ['💰 Saldo', formatRupiah(transaction.balanceAfter != null ? transaction.balanceAfter : user.balance)],
      ['📅 Waktu', this.formatDepositTimeFull(transaction.completedAt ? new Date(transaction.completedAt) : new Date())]
    ];
  }

  // Rich Message: (foto banner) > judul > garis > tabel > tombol > footer
  buildWithdrawBlocks(transaction, user, media = null) {
    const siteUrl = this.settings?.siteUrl || SITE_URL;
    const name = String(this.settings?.name || 'Payment');
    const blocks = [];
    if (media) blocks.push({ type: 'photo', photo: { type: 'photo', media } });
    blocks.push(
      { type: 'heading', size: 2, text: '✅ WITHDRAW SUKSES' },
      { type: 'divider' },
      {
        type: 'table',
        is_bordered: true,
        cells: this.buildWithdrawRows(transaction, user).map(([label, value]) => [
          { align: 'left', valign: 'middle', is_header: true, text: String(label) },
          { align: 'right', valign: 'middle', text: String(value) }
        ])
      },
      { type: 'buttons', buttons: [{ text: '💳 PAYMENT GATEWAY', style: 'link', url: siteUrl }] },
      { type: 'footer', text: `${name} Payment Gateway` }
    );
    return blocks;
  }

  buildWithdrawText(transaction, user) {
    const rows = this.buildWithdrawRows(transaction, user)
      .map(([k, v]) => `${escapeHtml(k)}: <b>${escapeHtml(v)}</b>`).join('\n');
    return `✅ <b>WITHDRAW SUKSES</b>\n\n${rows}`;
  }

  // Banner opsional: taruh gambar di assets/withdraw_sukses.png (atau .jpg).
  // Diunggah sekali untuk mendapat file_id, lalu dipakai ulang; bila tidak ada, log tetap terkirim tanpa foto.
  async withdrawBannerMedia() {
    const dir = path.join(__dirname, 'assets');
    const file = ['withdraw_sukses.png', 'withdraw_sukses.jpg', 'withdraw_sukses.jpeg']
      .find(f => fs.existsSync(path.join(dir, f)));
    if (!file) return [];
    const out = [];
    let fileId = this.receiptFileIds.get(file);
    if (!fileId && this.ownerId) {
      try {
        const sent = await this.bot.telegram.sendPhoto(this.ownerId, { source: fs.readFileSync(path.join(dir, file)), filename: file }, { disable_notification: true, noRich: true });
        const photos = sent && sent.photo;
        fileId = Array.isArray(photos) && photos.length ? photos[photos.length - 1].file_id : null;
        if (sent && sent.message_id) await this.bot.telegram.deleteMessage(this.ownerId, sent.message_id).catch(() => {});
        if (fileId) this.receiptFileIds.set(file, fileId);
      } catch (e) {
        console.error('Upload banner withdraw gagal:', e.message);
      }
    }
    if (fileId) out.push(fileId);
    return out;
  }

  // Kirim log withdraw sukses ke channel sebagai Rich Message (fallback: tanpa foto -> teks biasa)
  async notifyWithdrawSuccessToChannel(transaction, user) {
    if (!this.running || !this.bot || !this.settings) return false;
    const chatId = this.getChannelChatId();
    if (!chatId) {
      this.reportChannelFailure('Channel Telegram belum diatur atau formatnya tidak valid. Isi lewat /pengaturan → Bot & Channel dengan @username channel atau ID channel (-100xxxxxxxxxx).');
      return false;
    }
    try {
      const medias = await this.withdrawBannerMedia();
      for (const media of [...medias, null]) {
        try {
          const sent = await this.rich.sendRichBlocks(chatId, this.buildWithdrawBlocks(transaction, user, media));
          return sent || true;
        } catch (e) {
          console.error(`Rich withdraw gagal${media ? ' (dengan foto)' : ''}:`, e.message);
        }
      }
      const sentText = await this.bot.telegram.sendMessage(chatId, this.buildWithdrawText(transaction, user), { parse_mode: 'HTML', reply_markup: this.buildResultKeyboard(), noRich: true });
      return sentText || true;
    } catch (e) {
      console.error('Gagal kirim log withdraw ke channel:', e.message);
      this.reportChannelFailure(this.describeChannelError(e, chatId));
      return false;
    }
  }

  // ===== LOG CHANNEL: MAINTENANCE WD MANUAL (ditutup / dibuka kembali) =====
  buildManualWdMaintenanceBlocks(active, closure) {
    const name = String(this.settings?.name || 'Payment');
    const [startTxt, endTxt] = String(closure.hours || '').split(' - ');
    const rows = active
      ? [
          ['📌 Status', 'AKTIF'],
          ['🕒 Mulai', `${startTxt || '-'} WIB`],
          ['⏰ Selesai', `${endTxt || '-'} WIB`],
          ['📋 WD Manual', 'Ditutup sementara'],
          ['⚡ WD Instant', 'Tetap tersedia']
        ]
      : [
          ['📌 Status', 'NONAKTIF'],
          ['🕒 Waktu', `${endTxt || '-'} WIB`],
          ['📋 WD Manual', 'Kembali dibuka']
        ];
    return [
      { type: 'heading', size: 2, text: active ? '🛠 MAINTENANCE WD MANUAL' : '✅ MAINTENANCE WD MANUAL SELESAI' },
      { type: 'divider' },
      {
        type: 'table',
        is_bordered: true,
        cells: rows.map(([label, value]) => [
          { align: 'left', valign: 'middle', is_header: true, text: label },
          { align: 'right', valign: 'middle', text: value }
        ])
      },
      { type: 'footer', text: `${name} System` }
    ];
  }

  // Kirim log ke channel sebagai Rich Message (fallback: teks biasa). Return true bila terkirim.
  async notifyManualWdMaintenance(active, closure) {
    if (!this.running || !this.bot || !this.settings) return false;
    const chatId = this.getChannelChatId();
    if (!chatId) return false;
    try {
      const sent = await this.rich.sendRichBlocks(chatId, this.buildManualWdMaintenanceBlocks(active, closure));
      return sent || true;
    } catch (e) {
      console.error('Rich maintenance WD gagal:', e.message);
    }
    try {
      const [startTxt, endTxt] = String(closure.hours || '').split(' - ');
      const text = active
        ? `🛠 <b>MAINTENANCE WD MANUAL</b>\n\n📌 Status: <b>AKTIF</b>\n🕒 Mulai: <b>${escapeHtml(startTxt || '-')} WIB</b>\n⏰ Selesai: <b>${escapeHtml(endTxt || '-')} WIB</b>\n📋 WD Manual: <b>Ditutup sementara</b>\n⚡ WD Instant: <b>Tetap tersedia</b>`
        : `✅ <b>MAINTENANCE WD MANUAL SELESAI</b>\n\n📌 Status: <b>NONAKTIF</b>\n🕒 Waktu: <b>${escapeHtml(endTxt || '-')} WIB</b>\n📋 WD Manual: <b>Kembali dibuka</b>`;
      return await this.sendToChannel(text);
    } catch (e) {
      console.error('Gagal kirim log maintenance WD:', e.message);
      return false;
    }
  }

  // ===== LOG CHANNEL: USER DAFTAR =====
  async logChannelRegister(user) {
    const text = `${this.brandHeader()}\n\n` +
      `👤 <b>USER BARU DAFTAR</b>\n\n` +
      `🙍 <b>Username</b>: <b>${escapeHtml(user.username)}</b>\n` +
      `📧 <b>Email</b>: ${escapeHtml(user.email)}\n\n` +
      `<i>⏰ ${this.formatTime()}</i>`;
    await this.sendToChannel(text);
  }

  // ===== LOG CHANNEL: DEPOSIT BERHASIL (sudah ada via notifyDepositToChannel, ini alias) =====

  // ===== LOG CHANNEL: PERMINTAAN WD (manual) =====
  async logChannelWdRequest(transaction, user) {
    const text = `${this.brandHeader()}\n\n` +
      `🏧 <b>PERMINTAAN WITHDRAW</b>\n\n` +
      `🆔 <b>ID</b>: <code>${escapeHtml(String(transaction._id))}</code>\n` +
      `👤 <b>User</b>: <b>${escapeHtml(user.username)}</b>\n` +
      `💳 <b>Metode</b>: ${escapeHtml(transaction.method)}\n` +
      `🏦 <b>No. Rekening</b>: ${escapeHtml(this.sensorAccount(transaction.accountNumber))}\n` +
      `👁 <b>Nama Ewallet</b>: ${escapeHtml(transaction.accountName || '-')}\n` +
      `💰 <b>Jumlah</b>: ${formatRupiah(transaction.amount)}\n` +
      `🧾 <b>Biaya</b>: ${formatRupiah(transaction.fee)}\n` +
      `💼 <b>Saldo Tersisa</b>: ${formatRupiah(user.balance)}\n` +
      `📌 <b>Status</b>: 🕐 Menunggu Konfirmasi Admin\n\n` +
      `<i>⏰ ${this.formatTime()}</i>`;
    await this.sendToChannel(text);
  }

  // ===== LOG CHANNEL: WD DIPROSES (instan) =====
  async logChannelWdProcessed(transaction, user) {
    const text = `${this.brandHeader()}\n\n` +
      `⚙️ <b>WITHDRAW SEDANG DIPROSES</b>\n\n` +
      `🆔 <b>ID</b>: <code>${escapeHtml(String(transaction._id))}</code>\n` +
      `👤 <b>User</b>: <b>${escapeHtml(user.username)}</b>\n` +
      `💳 <b>Metode</b>: ${escapeHtml(transaction.method)}\n` +
      `🏦 <b>No. Rekening</b>: ${escapeHtml(this.sensorAccount(transaction.destination || transaction.accountNumber))}\n` +
      `💰 <b>Jumlah</b>: ${formatRupiah(transaction.amount)}\n` +
      `🔁 <b>Tipe</b>: Otomatis\n\n` +
      `<i>⏰ ${this.formatTime()}</i>`;
    await this.sendToChannel(text);
  }

  // ===== LOG CHANNEL: WD DITOLAK =====
  async logChannelWdRejected(transaction, user, reason) {
    const text = `${this.brandHeader()}\n\n` +
      `❌ <b>WITHDRAW DITOLAK</b>\n\n` +
      `🆔 <b>ID</b>: <code>${escapeHtml(String(transaction._id))}</code>\n` +
      `👤 <b>User</b>: <b>${escapeHtml(user.username)}</b>\n` +
      `💳 <b>Metode</b>: ${escapeHtml(transaction.method)}\n` +
      `🏦 <b>No. Rekening</b>: ${escapeHtml(this.sensorAccount(transaction.accountNumber))}\n` +
      `💰 <b>Jumlah</b>: ${formatRupiah(transaction.amount)}\n` +
      `⚠️ <b>Alasan</b>: ${escapeHtml(reason || '-')}\n` +
      `🔄 <b>Saldo Dikembalikan</b>: ${formatRupiah(transaction.amount + transaction.fee)}\n\n` +
      `<i>⏰ ${this.formatTime()}</i>`;
    await this.sendToChannel(text);
  }

  async notifyError(endpoint, errorMessage) {
    if (!this.running || !this.bot || !this.ownerId) return;
    const text = `⚠️ <b>ERROR TERDETEKSI</b>\n\n` +
      `🔗 <b>Endpoint</b>: <code>${escapeHtml(endpoint)}</code>\n` +
      `🕐 <b>Waktu</b>: ${this.formatTime()}\n` +
      `📄 <b>Pesan</b>: ${escapeHtml(String(errorMessage ?? '').slice(0, 800))}`;
    try {
      await this.bot.telegram.sendMessage(this.ownerId, text, { parse_mode: 'HTML' });
    } catch (e) {
      console.error('Gagal kirim notifikasi error:', e.message);
    }
  }

  buildBlocklistView() {
    const items = ipGuard.list();
    const shown = items.slice(0, 10);
    const rows = shown.map(entry => [{ text: `🔓 ${entry.ip}`, callback_data: `unblock_${entry.ip}` }]);
    rows.push([{ text: '🔄 Refresh', callback_data: 'blocklist' }]);
    const body = shown.length
      ? shown.map((entry, index) => `${index + 1}. <code>${escapeHtml(entry.ip)}</code>
${escapeHtml(entry.reason)}
Sisa: ${ipGuard.remainingOf(entry)}`).join(LINE_BREAK + LINE_BREAK)
      : 'Tidak ada IP yang sedang diblokir.';
    const more = items.length > shown.length ? `${LINE_BREAK}${LINE_BREAK}<i>+${items.length - shown.length} IP lainnya</i>` : '';
    const text = `🛡️ <b>Daftar IP Diblokir</b> (${items.length})

${body}${more}

<i>Ketuk IP untuk membuka blokir, atau pakai /unblock &lt;ip&gt;</i>`;
    return { text, keyboard: { inline_keyboard: rows } };
  }

  async notifyIpBlocked(entries) {
    if (!this.running || !this.bot || !this.ownerId || !entries.length) return;
    let text;
    let keyboard;
    if (entries.length === 1) {
      const entry = entries[0];
      text = `🛡️ <b>IP DIBLOKIR OTOMATIS</b>\n\n` +
        `🌐 <b>IP</b>: <code>${escapeHtml(entry.ip)}</code>\n` +
        `📋 <b>Alasan</b>: ${escapeHtml(entry.reason)}\n` +
        `⏱ <b>Durasi</b>: ${ipGuard.durationOf(entry)}\n` +
        `🔢 <b>Pelanggaran ke</b>: ${entry.offenses}\n` +
        `📊 <b>Total Request</b>: ${entry.hits}\n\n` +
        `<i>⏰ ${this.formatTime(new Date(entry.blockedAt))}</i>`;
      keyboard = { inline_keyboard: [[{ text: '🔓 Buka Blokir', callback_data: `unblock_${entry.ip}`, style: 'success' }, { text: '📋 Daftar Blokir', callback_data: 'blocklist' }]] };
    } else {
      const lines = entries.slice(0, 10).map(entry => `• <code>${escapeHtml(entry.ip)}</code> — ${escapeHtml(entry.reason)} (${ipGuard.durationOf(entry)})`).join(LINE_BREAK);
      const more = entries.length > 10 ? `${LINE_BREAK}<i>+${entries.length - 10} IP lainnya</i>` : '';
      text = `🛡️ <b>${entries.length} IP DIBLOKIR OTOMATIS</b>\n\n${lines}${more}\n\n<i>⏰ ${this.formatTime()}</i>`;
      keyboard = { inline_keyboard: [[{ text: '📋 Lihat Daftar Blokir', callback_data: 'blocklist' }]] };
    }
    try {
      await this.bot.telegram.sendMessage(this.ownerId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    } catch (e) {
      console.error('Notif IP diblokir gagal:', e.message);
    }
  }

  async createBackup(ctx) {
    try {
      const Id = await ctx.reply("🔄 Backup Processing...");
      await ctx.telegram.deleteMessage(ctx.chat.id, Id.message_id);
      const bulanIndo = ["Januari","Februari","Maret","April","Mei","Juni","Juli","Agustus","September","Oktober","November","Desember"];
      const tgl = new Date();
      const tanggal = tgl.getDate().toString().padStart(2,"0");
      const bulan = bulanIndo[tgl.getMonth()];
      const name = `Nevapedia-${tanggal}-${bulan}-${tgl.getFullYear()}`;
      const exclude = ["node_modules","package-lock.json","yarn.lock",".npm",".cache",".git"];
      const filesToZip = fs.readdirSync(".").filter(f => !exclude.includes(f) && f !== "");
      if (!filesToZip.length) return ctx.reply("❌ Tidak ada file yang dapat di backup!");
      const output = fs.createWriteStream(path.join(require('os').tmpdir(), `${name}.zip`));
      const archive = archiver("zip", { zlib: { level: 9 } });
      output.on('close', async () => {
        try {
          await ctx.telegram.sendDocument(this.ownerId, { source: path.join(require('os').tmpdir(), `${name}.zip`) }, { caption: `✅ <b>Backup Script selesai!</b>`, parse_mode: "HTML" });
          fs.unlinkSync(path.join(require('os').tmpdir(), `${name}.zip`));
          if (ctx.chat.id.toString() !== this.ownerId.toString()) await ctx.reply("✅ <b>Backup script selesai!</b>\n📁 File telah dikirim ke chat pribadi owner.", { parse_mode: "HTML" });
        } catch (err) {
          console.error("Gagal kirim file backup:", err);
          this.notifyError('/backup (sendDocument)', err.message);
          await ctx.reply("❌ Error! Gagal mengirim file backup.");
        }
      });
      archive.on('error', async (err) => {
        console.error("Archive Error:", err);
        this.notifyError('/backup (archive)', err.message);
        await ctx.reply("❌ Error! Gagal membuat file backup.");
      });
      archive.pipe(output);
      for (let file of filesToZip) {
        const stat = fs.statSync(file);
        if (stat.isDirectory()) archive.directory(file, file);
        else archive.file(file, { name: file });
      }
      await archive.finalize();
    } catch (err) {
      console.error("Backup Error:", err);
      this.notifyError('/backup (global)', err.message);
      await ctx.reply("❌ Error! Terjadi kesalahan saat proses backup.");
    }
  }

  // Pesan WD berupa Rich Message (message.text kosong), jadi teks aslinya diambil dari
  // penyimpanan rich layer; kalau sudah hilang (bot restart) dibangun ulang dari database.
  async finishWithdrawMessage(ctx, statusHtml, trx = null) {
    const msg = ctx.callbackQuery.message || {};
    const saved = this.rich ? this.rich.recall(ctx.chat.id, msg.message_id) : null;
    let original = saved ? saved.html : (msg.text ? escapeHtml(msg.text) : '');
    if (!original && trx) {
      const u = await this.models.User.findById(trx.userId).lean().catch(() => null);
      if (u) original = this.buildWithdrawRequestHtml(trx, u);
    }
    if (!original) original = `🏧 <b>WITHDRAW</b>${trx ? ` <code>${escapeHtml(String(trx._id))}</code>` : ''}`;
    await ctx.editMessageText(`${original}\n\n${statusHtml}`, { parse_mode: 'HTML' });
    try {
      await ctx.telegram.unpinChatMessage(ctx.chat.id, msg.message_id);
    } catch (e) {
      console.error('Gagal unpin pesan withdraw:', e.message);
    }
  }

  // Ganti tombol pada pesan WD. Tombol ada di dalam Rich Message, jadi pesan diedit ulang;
  // kalau teks aslinya sudah hilang (bot restart) dibangun ulang dari database.
  async swapWithdrawKeyboard(ctx, keyboard, wdId) {
    const msg = ctx.callbackQuery.message || {};
    if ((this.rich && this.rich.recall(ctx.chat.id, msg.message_id)) || msg.text) {
      return ctx.editMessageReplyMarkup(keyboard);
    }
    const trx = await this.models.Transaction.findOne({ _id: wdId, type: 'withdraw' });
    const u = trx ? await this.models.User.findById(trx.userId).lean() : null;
    if (trx && u) return ctx.editMessageText(this.buildWithdrawRequestHtml(trx, u), { parse_mode: 'HTML', reply_markup: keyboard });
    return ctx.editMessageReplyMarkup(keyboard);
  }

  async approveWithdrawal(ctx, wdId) {
    try {
      const trx = await this.models.Transaction.findOne({ _id: wdId, type: 'withdraw' });
      if (!trx || trx.status !== 'pending') return ctx.editMessageText('⚠️ Withdrawal tidak ditemukan atau sudah diproses.');
      trx.status = 'success'; trx.completedAt = new Date(); await trx.save();
      const user = await this.models.User.findById(trx.userId).lean();
      if (user) {
        this.notifyWithdrawSuccessToChannel(trx, user);
        sendWebhook(user, 'withdraw.success', { withdraw_id: trx._id, amount: trx.amount, fee: trx.fee, method: trx.method, account_number: trx.accountNumber, status: 'success', balance_after: trx.balanceAfter || user.balance });
        Notification.create({ userId: trx.userId, type: 'wd_approved', title: 'Withdraw Disetujui ✅', message: `Withdraw ${formatRupiah(trx.amount)} via ${trx.method} telah disetujui. Saldo akhir: ${formatRupiah(trx.balanceAfter || user.balance)}`, transactionId: trx._id }).catch(() => {});
      }
      await this.finishWithdrawMessage(ctx, '✅ <b>Approved</b>', trx);
    } catch (e) {
      console.error(e);
      this.notifyError('/approveWithdrawal', e.message);
      ctx.editMessageText('❌ Gagal approve.').catch(() => {});
    }
  }

  async showRejectReasons(ctx, wdId) {
    const keyboard = { inline_keyboard: [
      [{ text: '1. Data Ewallet Tidak Valid', callback_data: `rejectReason_${wdId}_0` }],
      [{ text: '2. Nama Akun Tidak Valid', callback_data: `rejectReason_${wdId}_1` }],
      [{ text: '3. Metode Penarikan Tidak Valid', callback_data: `rejectReason_${wdId}_2` }],
      [{ text: '🔙 Batalkan', callback_data: `cancelReject_${wdId}` }]
    ]};
    await this.swapWithdrawKeyboard(ctx, keyboard, wdId);
  }

  async rejectWithdrawal(ctx, wdId, reason) {
    try {
      const trx = await this.models.Transaction.findOne({ _id: wdId, type: 'withdraw' });
      if (!trx || trx.status !== 'pending') return ctx.editMessageText('⚠️ Withdrawal tidak ditemukan atau sudah diproses.');
      trx.status = 'rejected'; trx.adminNote = reason; trx.completedAt = new Date();
      await this.models.User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount + trx.fee } });
      const userAfter = await this.models.User.findById(trx.userId);
      trx.balanceAfter = userAfter.balance;
      await trx.save();
      const user = await this.models.User.findById(trx.userId).lean();
      if (user) {
        this.logChannelWdRejected(trx, user, reason).catch(() => {});
        sendWebhook(user, 'withdraw.rejected', { withdraw_id: trx._id, amount: trx.amount, fee: trx.fee, method: trx.method, reason, status: 'rejected', balance_after: trx.balanceAfter || user.balance });
        Notification.create({ userId: trx.userId, type: 'wd_rejected', title: 'Withdraw Ditolak ❌', message: `Withdraw ${formatRupiah(trx.amount)} via ${trx.method} ditolak. Alasan: ${reason}. Saldo dikembalikan: ${formatRupiah(trx.amount + trx.fee)}`, transactionId: trx._id }).catch(() => {});
      }
      await this.finishWithdrawMessage(ctx, `❌ <b>Ditolak</b>\nAlasan: ${escapeHtml(reason)}`, trx);
    } catch (e) {
      console.error(e);
      this.notifyError('/rejectWithdrawal', e.message);
      ctx.editMessageText('❌ Gagal reject.').catch(() => {});
    }
  }
}

// ================== GLOBAL MIDDLEWARE (AUTH) ==================
app.use(async (req, res, next) => {
  res.locals.user = null;
  if (req.session.userId) {
    try {
      const user = await User.findById(req.session.userId);
      if (user) res.locals.user = user.toObject();
    } catch {}
  }
  if (req.session.userRole === 'admin') ipGuard.trust(req.clientIp);
  res.locals.settings = await getSettings();
  res.locals.currentPath = req.path;
  res.locals.error = req.session.errorMsg || null;
  res.locals.success = req.session.successMsg || null;
  delete req.session.errorMsg;
  delete req.session.successMsg;
  next();
});

function isAuth(req, res, next) {
  if (req.session.userId) return next();
  res.redirect('/login');
}

function isAdmin(req, res, next) {
  if (req.session.userRole === 'admin') return next();
  res.redirect('/login');
}

// ================== SEED ==================
async function seed() {
  const ex = await User.findOne({ role: "admin" });
  if (!ex) {
    await User.create({ username: 'admin', email: 'admin@gmail.com', password: hashPassword('pii14'), role: 'admin' });
    console.log(`🔑 Admin Account Default\nUsername: admin\nPassword: pii14`);
  }
  const settings = await getSettings();
  if (!settings.withdrawMethods || settings.withdrawMethods.length === 0) {
    settings.withdrawMethods = [
      { name: 'Dana', fee: 1000, min: 10000, max: 1000000 },
      { name: 'GoPay', fee: 2000, min: 10000, max: 1000000 }
    ];
    await settings.save();
  }
}

// ================== ROUTES DASHBOARD / AUTH ==================
// ================== PUBLIC MONITORING (HALAMAN AWAL) ==================
const PUBLIC_STATS_TTL = 15 * 1000;
const PUBLIC_BUCKET_MS = 30 * 60 * 1000; // 1 titik grafik = 30 menit, total 48 titik (24 jam)
let publicStatsCache = { at: 0, data: null };

async function buildPublicStats() {
  const now = Date.now();
  if (publicStatsCache.data && now - publicStatsCache.at < PUBLIC_STATS_TTL) return publicStatsCache.data;

  const since = new Date(now - 24 * 60 * 60 * 1000);
  const prevSince = new Date(now - 48 * 60 * 60 * 1000);
  const bucketExpr = { $floor: { $divide: [{ $toLong: '$createdAt' }, PUBLIC_BUCKET_MS] } };

  const [series, depositNow, depositPrev, withdrawNow, statusAgg, totalUsers, totalProjects, recent] = await Promise.all([
    Transaction.aggregate([
      { $match: { type: 'deposit', status: 'paid', createdAt: { $gte: since } } },
      { $group: { _id: bucketExpr, amount: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]),
    Transaction.aggregate([
      { $match: { type: 'deposit', status: 'paid', createdAt: { $gte: since } } },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]),
    Transaction.aggregate([
      { $match: { type: 'deposit', status: 'paid', createdAt: { $gte: prevSince, $lt: since } } },
      { $group: { _id: null, amount: { $sum: '$amount' } } }
    ]),
    Transaction.aggregate([
      { $match: { type: 'withdraw', status: 'success', createdAt: { $gte: since } } },
      { $group: { _id: null, amount: { $sum: '$amount' } } }
    ]),
    Transaction.aggregate([
      { $match: { type: 'deposit', createdAt: { $gte: since }, status: { $in: ['paid', 'expired', 'cancelled'] } } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]),
    User.countDocuments({ role: 'user' }),
    User.countDocuments({ role: 'user', projectName: { $nin: ['', null] } }),
    Transaction.find({ type: 'deposit', status: 'paid' }).sort({ createdAt: -1 }).limit(6).select('amount createdAt').lean()
  ]);

  // Susun 48 titik grafik (lama -> baru), bucket kosong diisi 0
  const currentBucket = Math.floor(now / PUBLIC_BUCKET_MS);
  const map = new Map(series.map(r => [r._id, r]));
  const points = [];
  for (let i = 47; i >= 0; i--) {
    const b = currentBucket - i;
    const r = map.get(b);
    points.push({ t: b * PUBLIC_BUCKET_MS, amount: r ? r.amount : 0, count: r ? r.count : 0 });
  }

  const st = Object.fromEntries(statusAgg.map(r => [r._id, r.count]));
  const finished = (st.paid || 0) + (st.expired || 0) + (st.cancelled || 0);
  const successRate = finished > 0 ? Math.round(((st.paid || 0) / finished) * 1000) / 10 : null;

  const nowAmount = depositNow[0]?.amount || 0;
  const prevAmount = depositPrev[0]?.amount || 0;
  const changePct = prevAmount > 0 ? Math.round(((nowAmount - prevAmount) / prevAmount) * 1000) / 10 : null;

  const data = {
    generatedAt: now,
    depositAmount24h: nowAmount,
    depositCount24h: depositNow[0]?.count || 0,
    withdrawAmount24h: withdrawNow[0]?.amount || 0,
    totalUsers,
    totalProjects,
    changePct,
    successRate,
    points,
    recent: recent.map(r => ({ amount: r.amount, at: new Date(r.createdAt).getTime() }))
  };
  publicStatsCache = { at: now, data };
  return data;
}

app.get('/api/public/stats', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await buildPublicStats());
  } catch (e) {
    console.error('public stats error:', e.message);
    res.status(500).json({ error: 'stats_unavailable' });
  }
});

app.get('/', async (req, res) => {
  let pubStats = null;
  try { pubStats = await buildPublicStats(); } catch (e) { console.error('home stats error:', e.message); }
  res.render('home', { pubStats });
});

app.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect(req.session.userRole === 'admin' ? '/admin/dashboard' : '/dashboard');
  res.render('login');
});

app.get('/register', (req, res) => {
  if (req.session.userId) return res.redirect(req.session.userRole === 'admin' ? '/admin/dashboard' : '/dashboard');
  res.render('register');
});

app.post('/login', Limiter, async (req, res) => {
  const { login, password } = req.body;
  if (!login || !password) { req.session.errorMsg = 'Harap isi semua field'; return res.redirect('/login'); }
  const isEmail = login.includes('@');
  let user;
  if (isEmail) {
    user = await User.findOne({ email: login.toLowerCase() });
    if (user && user.role === 'admin') { req.session.errorMsg = 'Admin hanya dapat login menggunakan username'; return res.redirect('/login'); }
  } else {
    user = await User.findOne({ username: login.toLowerCase() });
  }
  if (!user || !verifyPassword(password, user.password)) { req.session.errorMsg = 'Username/email atau kata sandi salah'; return res.redirect('/login'); }
  if (user.suspended) { req.session.errorMsg = 'Akun Anda dinonaktifkan'; return res.redirect('/login'); }
  req.session.userId = user._id;
  req.session.userRole = user.role;
  if (user.role === 'admin') return res.redirect('/admin/dashboard');
  req.session.showSocialPopup = true;
  req.session.socialPopupSeen = false;
  req.session.showIntro = true;
  res.redirect('/dashboard');
});

app.post('/register', Limiter, async (req, res) => {
  const { username, email, password } = req.body;
  const trimmedUsername = username?.trim() || '';
  if (!trimmedUsername) { req.session.errorMsg = 'Username tidak boleh kosong'; return res.redirect('/register'); }
  if (!/^[a-zA-Z0-9]+$/.test(trimmedUsername)) { req.session.errorMsg = 'Username hanya boleh berisi huruf dan angka'; return res.redirect('/register'); }
  if (trimmedUsername.length > 15) { req.session.errorMsg = 'Username maksimal 15 karakter'; return res.redirect('/register'); }
  const normalizedUsername = trimmedUsername.toLowerCase();
  const normalizedEmail = email?.trim().toLowerCase();
  try {
    const existingUsername = await User.findOne({ username: normalizedUsername });
    if (existingUsername) { req.session.errorMsg = 'Username sudah terdaftar'; return res.redirect('/register'); }
    const existingEmail = await User.findOne({ email: normalizedEmail });
    if (existingEmail) { req.session.errorMsg = 'Email sudah terdaftar'; return res.redirect('/register'); }
    const user = await User.create({ username: normalizedUsername, email: normalizedEmail, password: hashPassword(password) });
    await createWithRetry(ApiKey, { userId: user._id, key: generateApiKey() });
    req.session.userId = user._id;
    req.session.userRole = 'user';
    req.session.showSocialPopup = true;
    req.session.socialPopupSeen = false;
    req.session.showIntro = true;
    if (botManager) botManager.logChannelRegister(user).catch(() => {});
    return res.redirect('/dashboard');
  } catch (err) {
    if (err.name === 'ValidationError') {
      req.session.errorMsg = Object.values(err.errors).map(e => e.message).join(', ');
    } else {
      req.session.errorMsg = 'Gagal mendaftar, periksa kembali data Anda';
    }
    return res.redirect('/register');
  }
});

app.get('/forgot-password', (req, res) => {
  if (req.session.userId) return res.redirect(req.session.userRole === 'admin' ? '/admin/dashboard' : '/dashboard');
  res.render('forgot_password');
});

app.post('/forgot-password', Limiter, async (req, res) => {
  const { login } = req.body;
  if (!login) { req.session.errorMsg = 'Harap masukkan email atau username Anda.'; return res.redirect('/forgot-password'); }
  try {
    const settings = await getSettings();
    if (!settings.smtpUser || !settings.smtpPass) { req.session.errorMsg = 'Fitur lupa password belum tersedia.'; return res.redirect('/forgot-password'); }
    const isEmail = login.includes('@');
    let user;
    if (isEmail) user = await User.findOne({ email: login.toLowerCase() });
    else user = await User.findOne({ username: login.toLowerCase() });
    if (!user) { req.session.errorMsg = 'Akun tidak ditemukan.'; return res.redirect('/forgot-password'); }
    if (!user.email) { req.session.errorMsg = 'Akun ini tidak memiliki alamat email yang valid.'; return res.redirect('/forgot-password'); }
    const token = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = token;
    user.resetPasswordExpires = Date.now() + 30 * 60 * 1000;
    await user.save();
    const resetLink = `http://${req.headers.host}/reset-password/${token}`;
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 587, secure: false,
      auth: { user: settings.smtpUser, pass: settings.smtpPass },
      tls: { rejectUnauthorized: false },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 10000
    });
    await transporter.sendMail({
      to: user.email,
      from: `"${settings.name}" <${settings.smtpUser}>`,
      subject: `Permintaan Reset Password`,
      html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;background-color:#f9f9f9;padding:40px 20px;margin:0;"><div style="max-width:500px;margin:0 auto;background-color:#ffffff;border:1px solid #dddddd;border-radius:2px;overflow:hidden;"><div style="padding:28px 24px 0;text-align:center;"><h2 style="color:#1f2937;font-size:20px;font-weight:600;margin:0 0 4px;">${settings.name}</h2><p style="color:#1f2937;font-size:14px;margin:0 0 4px;">${settings.title}</p></div><div style="padding:24px;"><p style="color:#4b5563;font-size:14px;line-height:1.5;margin:0 0 20px;">Halo <strong style="color:#1f2937;">${user.username}</strong>,<br>Kami menerima permintaan untuk mengatur ulang kata sandi akun Anda di <strong>${settings.name}</strong>. Jika ini memang Anda, silakan klik tombol di bawah ini:</p><div style="text-align:center;margin-bottom:24px;"><a href="${resetLink}" style="display:inline-block;background-color:#3b82f6;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:2px;font-weight:600;font-size:14px;line-height:1.5;">Ganti Password Saya</a></div><p style="color:#dc2626;font-size:13px;font-weight:600;text-align:center;margin-bottom:24px;background-color:#fef2f2;border:1px solid #fecaca;padding:10px 14px;border-radius:2px;">Tautan ini hanya berlaku selama 30 menit.</p><div style="border-top:1px solid #dddddd;padding-top:20px;margin-top:8px;"><p style="color:#9ca3af;font-size:14px;line-height:1.5;margin:0;">Jika tombol di atas tidak berfungsi, salin dan tempel URL berikut ke browser Anda:<br><a href="${resetLink}" style="color:#3b82f6;word-break:break-all;text-decoration:none;">${resetLink}</a></p></div></div></div><div style="text-align:center;max-width:480px;margin:20px auto 0;"><p style="color:#9ca3af;font-size:14px;margin:0;">&copy; ${new Date().getFullYear()} ${settings.name}. All rights reserved.</p></div></div>`
    });
    req.session.successMsg = `Link reset password telah dikirim ke email.`;
    res.redirect('/forgot-password');
  } catch (error) {
    console.error('Error Forgot Password:', error);
    if (botManager) botManager.notifyError('/forgot-password', error.message);
    req.session.errorMsg = 'Gagal memproses pesan email.';
    res.redirect('/forgot-password');
  }
});

app.get('/reset-password/:token', async (req, res) => {
  try {
    const user = await User.findOne({ resetPasswordToken: req.params.token, resetPasswordExpires: { $gt: Date.now() } });
    if (!user) { req.session.errorMsg = 'Token reset password tidak valid atau sudah kedaluwarsa (berlaku 30 menit).'; return res.redirect('/forgot-password'); }
    res.render('reset_password', { token: req.params.token });
  } catch (error) { res.redirect('/login'); }
});

app.post('/reset-password/:token', async (req, res) => {
  try {
    const user = await User.findOne({ resetPasswordToken: req.params.token, resetPasswordExpires: { $gt: Date.now() } });
    if (!user) { req.session.errorMsg = 'Token reset password tidak valid atau sudah kedaluwarsa.'; return res.redirect('/forgot-password'); }
    const { password, confirmPassword } = req.body;
    if (password !== confirmPassword) { req.session.errorMsg = 'Password dan konfirmasi password tidak cocok.'; return res.redirect(`/reset-password/${req.params.token}`); }
    user.password = hashPassword(password);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();
    req.session.successMsg = 'Password berhasil diubah. Silakan login dengan password baru.';
    res.redirect('/login');
  } catch (error) { req.session.errorMsg = 'Gagal mereset password.'; res.redirect(`/reset-password/${req.params.token}`); }
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/login'); });

// ================== USER DASHBOARD ==================
app.get('/dashboard', isAuth, async (req, res) => {
  if (req.session.userRole === 'admin') return res.redirect('/admin/dashboard');
  const user = res.locals.user;
  const totalDeposit = (await Transaction.aggregate([
    { $match: { userId: user._id, type: 'deposit', status: 'paid' } },
    { $group: { _id: null, total: { $sum: '$amount' } } }
  ]))[0]?.total || 0;
  const totalWithdraw = (await Transaction.aggregate([
    { $match: { userId: user._id, type: 'withdraw', status: 'success' } },
    { $group: { _id: null, total: { $sum: '$amount' } } }
  ]))[0]?.total || 0;
  const recentTrx = await Transaction.find({ userId: user._id, type: 'deposit' }).sort({ createdAt: -1 }).lean();
  const apiKeys = await ApiKey.find({ userId: req.session.userId }).lean();
  let pubStats = null;
  try { pubStats = await buildPublicStats(); } catch (e) { console.error('dashboard stats error:', e.message); }
  let socialLinks = [];
  if (req.session.showSocialPopup || !req.session.socialPopupSeen) {
    socialLinks = getSocialLinks(res.locals.settings);
    if (socialLinks.length) {
      req.session.socialPopupSeen = true;
      delete req.session.showSocialPopup;
    }
  }
  let introUser = null;
  if (req.session.showIntro) {
    introUser = user.username;
    delete req.session.showIntro;
  }
  res.render('dashboard', { user, totalDeposit, totalWithdraw, recentTrx, apiKeys, pubStats, socialLinks, introUser });
});

// Profile
app.get('/profile', isAuth, async (req, res) => {
  const user = await User.findById(req.session.userId).lean();
  const apiKeys = await ApiKey.find({ userId: req.session.userId }).lean();
  res.render('profile', { apiKeys, user });
});

// ===== TQ TO (ucapan terima kasih) =====
// Di .env hanya: TQTO_n_KEY (nama file foto di assets/), TQTO_n_TITLE, TQTO_n_URL. Teks terima kasih ada di views/tqto.ejs.
// Foto: letakkan file bernama <KEY>.png/.jpg/.jpeg/.webp/.gif di folder assets/ (contoh: assets/developer.png).
const TQTO_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
function safeTqUrl(u) {
  u = String(u || '').trim();
  return /^(https?:\/\/|tg:\/\/)/i.test(u) ? u : '';
}
function findTqPhoto(key) {
  if (!/^[a-z0-9_-]+$/i.test(key)) return null;
  for (const ext of TQTO_EXTS) {
    const f = path.join(__dirname, 'assets', key + '.' + ext);
    if (fs.existsSync(f)) return f;
  }
  return null;
}
function loadTqTo() {
  const people = [];
  for (let i = 1; i <= 50; i++) {
    const key = String(process.env['TQTO_' + i + '_KEY'] || '').trim();
    if (!key) continue;
    const photo = findTqPhoto(key);
    people.push({
      key,
      title: String(process.env['TQTO_' + i + '_TITLE'] || key).trim(),
      url: safeTqUrl(process.env['TQTO_' + i + '_URL']),
      photoUrl: photo ? '/tq-to/photo/' + encodeURIComponent(key) + '?v=' + Math.floor(fs.statSync(photo).mtimeMs) : ''
    });
  }
  return { people };
}

app.get('/tq-to', isAuth, async (req, res) => {
  const user = await User.findById(req.session.userId).lean();
  res.render('tqto', { user, tq: loadTqTo() });
});

app.get('/tq-to/photo/:key', isAuth, (req, res) => {
  const key = String(req.params.key || '');
  const listed = loadTqTo().people.some(p => p.key === key);
  const file = listed ? findTqPhoto(key) : null;
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=3600');
  res.sendFile(file);
});

app.post('/profile', isAuth, async (req, res) => {
  const { email, newPassword, projectName, callbackUrl, merchantLogoUrl } = req.body;
  try {
    const upd = { email };
    if (newPassword && newPassword.trim()) upd.password = hashPassword(newPassword);
    if (projectName !== undefined) {
      let trimmed = projectName.trim();
      if (trimmed.length > 25) trimmed = trimmed.substring(0, 25);
      upd.projectName = trimmed;
    }
    if (callbackUrl !== undefined) {
      const trimmedUrl = callbackUrl.trim();
      if (trimmedUrl === '') {
        upd.callbackUrl = '';
      } else {
        try {
          const parsed = new URL(trimmedUrl);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
          upd.callbackUrl = trimmedUrl;
        } catch (err) {
          req.session.errorMsg = 'Callback URL tidak valid. Gunakan URL lengkap (https://...).';
          return res.redirect('/profile');
        }
      }
    }
    if (merchantLogoUrl !== undefined) {
      const trimmedLogo = merchantLogoUrl.trim();
      if (trimmedLogo === '') {
        upd.merchantLogoUrl = '';
      } else {
        try {
          new URL(trimmedLogo);
          upd.merchantLogoUrl = trimmedLogo;
        } catch (err) {
          req.session.errorMsg = 'URL Logo tidak valid. Gunakan URL lengkap (https://...).';
          return res.redirect('/profile');
        }
      }
    }
    await User.findByIdAndUpdate(req.session.userId, upd);
    req.session.successMsg = 'Profil berhasil diperbarui';
    res.redirect('/profile');
  } catch (err) {
    if (err.code === 11000) req.session.errorMsg = 'Email sudah digunakan oleh pengguna lain';
    else req.session.errorMsg = 'Gagal memperbarui profil';
    if (botManager) botManager.notifyError('/profile', err.message);
    res.redirect('/profile');
  }
});

app.post('/api/user/api-key/regenerate', isAuth, async (req, res) => {
  await ApiKey.deleteMany({ userId: req.session.userId });
  const key = generateApiKey();
  try {
    await createWithRetry(ApiKey, { userId: req.session.userId, key });
    res.json({ apiKey: key });
  } catch (err) {
    if (botManager) botManager.notifyError('/api/user/api-key/regenerate', err.message);
    res.status(500).json({ error: 'Gagal membuat API key' });
  }
});

// ================== DEPOSIT ROUTE ==================
app.get('/deposit', isAuth, async (req, res) => {
  const settings = res.locals.settings;
  const deposits = await Transaction.find({ userId: req.session.userId, type: 'deposit' }).sort({ createdAt: -1 }).lean();
  res.render('deposit', { deposits, minDeposit: settings.minDeposit });
});

async function createDepositTransaction(userId, amount, settings) {
  if (!settings) settings = await getSettings();
  if (isNaN(amount) || amount < settings.minDeposit) throw new Error(`Minimal deposit adalah Rp ${settings.minDeposit.toLocaleString('id-ID')}`);

  const oneDayAgo = new Date(Date.now() - 30 * 60 * 1000);
  const lockedTx = await Transaction.find({
    type: 'deposit',
    status: { $in: ['pending', 'paid'] },
    createdAt: { $gte: oneDayAgo }
  }).select('fee');
  const usedFees = lockedTx.map(i => Number(i.fee)).filter(f => !isNaN(f));

  const minFee = settings.minFee ?? 0;
  const maxFee = settings.maxFee ?? 500;

  let availableFees = [];
  for (let i = minFee; i <= maxFee; i++) {
    if (!usedFees.includes(i)) availableFees.push(i);
  }

  if (availableFees.length === 0) {
    for (let i = maxFee + 1; i <= maxFee + 100; i++) {
      if (!usedFees.includes(i)) {
        availableFees.push(i);
        break;
      }
    }
  }

  if (availableFees.length === 0) throw new Error('Kode unik deposit sedang penuh. Silakan coba lagi beberapa menit.');

  let fee = availableFees[Math.floor(Math.random() * availableFees.length)];
  let total = amount + fee;
  const expiredMinutes = settings.qrisExpiredMinutes || 30;
  const expiredAt = new Date(Date.now() + expiredMinutes * 60 * 1000);

  let qrisImage, trxid, providerTotal = 0;
  if (settings.paymentGateway === 'orderkuota') {
    if (!settings.orderkuotaDomain || !settings.orderkuotaApiKey || !settings.orderkuotaUsername || !settings.orderkuotaToken) {
      throw new Error('Konfigurasi Orderkuota belum lengkap. Hubungi admin.');
    }
    const url = `https://${settings.orderkuotaDomain}/?action=createpayment&apikey=${settings.orderkuotaApiKey}&username=${settings.orderkuotaUsername}&amount=${total}&token=${settings.orderkuotaToken}`;
    try {
      const resp = await axios.get(url);
      const data = resp.data;
      if (!data.status) throw new Error('Gagal membuat QRIS via Orderkuota');
      trxid = data.result.trxid;
      qrisImage = await mirrorQrisImage(data.result.qris_image, trxid);
    } catch (e) {
      throw new Error('Gagal menghubungi Orderkuota: ' + e.message);
    }
  } else if (settings.paymentGateway === 'pakasir') {
    if (!settings.pakasirSlug || !settings.pakasirApiKey) throw new Error('Konfigurasi Pakasir belum lengkap. Hubungi admin.');
    try {
      const orderId = generateCustomId(startId.invoice);
      const result = await createPakasirQris(orderId, total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
    } catch (e) { throw new Error('Gagal menghubungi Pakasir: ' + e.message); }
  } else if (settings.paymentGateway === 'xendit') {
    if (!settings.xenditSecretKey) throw new Error('Konfigurasi Xendit belum lengkap. Hubungi admin.');
    try {
      const orderId = generateCustomId(startId.invoice);
      const result = await createXenditQris(orderId, total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
    } catch (e) { throw new Error('Gagal menghubungi Xendit: ' + (e.response?.data?.message || e.message)); }
  } else if (settings.paymentGateway === 'midtrans') {
    if (!settings.midtransServerKey || !settings.midtransClientKey) throw new Error('Konfigurasi Midtrans belum lengkap. Hubungi admin.');
    try {
      const orderId = generateCustomId(startId.invoice);
      const result = await createMidtransQris(orderId, total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
    } catch (e) { throw new Error('Gagal menghubungi Midtrans: ' + (e.response?.data?.status_message || e.message)); }
  } else if (settings.paymentGateway === 'casaku') {
    if (!settings.casakuLicenseKey || !settings.casakuQrId || !settings.casakuPackageIds) throw new Error('Konfigurasi Casaku belum lengkap. Hubungi admin.');
    try {
      const result = await createCasakuQris(total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
      providerTotal = result.total;
    } catch (e) { throw new Error('Gagal menghubungi Casaku: ' + (e.response?.data?.message || e.message)); }
  } else if (settings.paymentGateway === 'klikqris') {
    if (!settings.klikqrisApiKey || !settings.klikqrisMerchantId) throw new Error('Konfigurasi KlikQRIS belum lengkap. Hubungi admin.');
    try {
      const orderId = generateCustomId(startId.invoice);
      const result = await createKlikqrisQris(orderId, total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
      providerTotal = result.total;
    } catch (e) { throw new Error('Gagal menghubungi KlikQRIS: ' + (e.response?.data?.message || e.message)); }
  } else if (settings.paymentGateway === 'shopeepay') {
    try {
      const orderId = generateCustomId(startId.invoice);
      const result = await createShopeePayQris(orderId, total, settings);
      trxid = result.trxid;
      qrisImage = result.qrisImage;
    } catch (e) { throw new Error('Gagal menghubungi ShopeePay: ' + (e.response?.data?.responseMessage || e.message)); }
  } else {
    if (!settings.gopayToken || !settings.gopayStaticQr) throw new Error('Konfigurasi Payment Gateway belum lengkap.');
    const gopayBase = settings.gopayDomain || 'gomerch.vercel.app';
    const apiUrl = `https://${gopayBase}/api/qris/create?amount=${total}&static_qr=${encodeURIComponent(settings.gopayStaticQr)}`;
    trxid = generateCustomId(startId.invoice);
    let localOk = false;
    if (/^000201/.test(String(settings.gopayStaticQr).trim())) {
      try {
        qrisImage = await generateLocalQrisImage(settings.gopayStaticQr, total, trxid);
        localOk = true;
      } catch (e) { console.error('QRIS lokal gagal, pakai API:', e.message); }
    }
    if (!localOk) {
      const data = await callGopayApiWithRetry(apiUrl);
      if (!data.success) throw new Error('Gagal membuat QRIS');
      qrisImage = await mirrorQrisImage(data.image_url, trxid);
    }
  }

  if (providerTotal >= amount && providerTotal !== total) {
    total = providerTotal;
    fee = total - amount;
  }

  const deposit = await createWithRetry(Transaction, {
    _id: generateCustomId(startId.invoice),
    userId,
    type: 'deposit',
    amount,
    fee,
    total,
    trxid,
    qris_image: qrisImage,
    expiredAt,
    status: 'pending',
    reference: generateCustomId(startId.invoice),
    gateway: settings.paymentGateway
  }, 5, () => generateCustomId(startId.invoice));

  return deposit;
}

app.post('/invoice/create', isAuth, async (req, res) => {
  try {
    const amount = parseInt(req.body.amount);
    const settings = res.locals.settings;
    const deposit = await createDepositTransaction(req.session.userId, amount, settings);
    const user = await User.findById(req.session.userId).lean();
    return res.json({
      reference: deposit._id.toString(),
      id: deposit._id.toString(),
      amount: deposit.amount,
      fee: deposit.fee,
      total: deposit.total,
      qris_image: deposit.qris_image,
      createdAt: deposit.createdAt,
      expiredAt: deposit.expiredAt,
      status: 'pending',
      callback_url: user.callbackUrl || ''
    });
  } catch (e) {
    console.error('Create invoice error:', e.message);
    if (botManager) botManager.notifyError('/invoice/create', e.message);
    return res.status(400).json({ error: e.message });
  }
});

// ================== WITHDRAW ROUTES (WEB) ==================
// Pakasir & Midtrans tidak mendukung penarikan otomatis: withdraw instan dimatikan saat salah satunya aktif.
// Xendit mendukung payout otomatis via API, jadi withdraw instan memakai channel Xendit saat gateway ini aktif.
// Setiap hari yang ditandai sebagai hari libur (default Minggu) juga memaksa semua penarikan menjadi manual.
const manualOnlyGateways = ['pakasir', 'midtrans', 'casaku', 'klikqris', 'shopeepay'];

function getInstantWithdrawMethods(settings) {
  if (manualOnlyGateways.includes(settings.paymentGateway)) return [];
  if (settings.withdrawHolidayManualOnly && isWithdrawHoliday(settings)) return [];
  return (settings.instantWithdrawMethods || []).filter(m => m.active);
}

// ===== NOTIFIKASI USER =====
app.get('/api/user/notifications', isAuth, async (req, res) => {
  const notifs = await Notification.find({ userId: req.session.userId }).sort({ createdAt: -1 }).limit(20).lean();
  const unread = notifs.filter(n => !n.read).length;
  res.json({ ok: true, notifications: notifs, unread });
});

app.post('/api/user/notifications/read', isAuth, async (req, res) => {
  await Notification.updateMany({ userId: req.session.userId, read: false }, { $set: { read: true } });
  res.json({ ok: true });
});

app.get('/withdraw', isAuth, async (req, res) => {
  const settings = res.locals.settings;
  const instantMethods = getInstantWithdrawMethods(settings);
  const withdrawals = await Transaction.find({ userId: req.session.userId, type: 'withdraw' }).sort({ createdAt: -1 }).lean();
  const notifications = await Notification.find({ userId: req.session.userId }).sort({ createdAt: -1 }).limit(10).lean();
  await Notification.updateMany({ userId: req.session.userId, read: false }, { $set: { read: true } });
  const manualClosure = manualWithdrawClosure(settings);
  res.render('withdraw', { settings, withdrawals, withdrawMethods: settings.withdrawMethods || [], instantMethods, notifications, manualClosed: manualClosure.closed, manualClosedMessage: manualClosure.message || '', manualClosedReopen: manualClosure.reopenAt || '' });
});

app.post('/withdraw/request', isAuth, async (req, res) => {
  const settings = res.locals.settings;
  const manualClosure = manualWithdrawClosure(settings);
  if (manualClosure.closed) {
    req.session.errorMsg = manualClosure.message;
    return res.redirect('/withdraw');
  }
  const { amount, methodName, accountNumber, accountName } = req.body;
  if (!methodName || !accountNumber || !accountName || !accountName.trim()) {
    req.session.errorMsg = 'Harap lengkapi metode, nama e-wallet, dan nomor tujuan.';
    return res.redirect('/withdraw');
  }
  const amt = parseInt(amount);
  const selectedMethod = (settings.withdrawMethods || []).find(m => m.name === methodName);
  if (!selectedMethod) {
    req.session.errorMsg = 'Metode penarikan tidak valid.';
    return res.redirect('/withdraw');
  }
  if (selectedMethod.min && amt < selectedMethod.min) {
    req.session.errorMsg = `Minimal penarikan untuk ${selectedMethod.name} adalah Rp ${selectedMethod.min.toLocaleString('id-ID')}`;
    return res.redirect('/withdraw');
  }
  const maxAmount = selectedMethod.max || 1000000;
  if (amt > maxAmount) {
    req.session.errorMsg = `Maksimal penarikan untuk ${selectedMethod.name} adalah Rp ${maxAmount.toLocaleString('id-ID')}`;
    return res.redirect('/withdraw');
  }
  const fee = selectedMethod.fee || 0;
  const totalDeduct = amt + fee;
  const updatedUser = await User.findOneAndUpdate(
    { _id: req.session.userId, balance: { $gte: totalDeduct } },
    { $inc: { balance: -totalDeduct } },
    { new: true }
  );
  if (!updatedUser) {
    req.session.errorMsg = 'Saldo tidak cukup (termasuk biaya admin Rp ' + fee.toLocaleString('id-ID') + ')';
    return res.redirect('/withdraw');
  }
  try {
    const ref = 'W' + Date.now().toString(36).toUpperCase();
    const wd = await createWithRetry(Transaction, {
      _id: generateCustomId(startId.withdraw),
      userId: req.session.userId,
      type: 'withdraw',
      amount: amt,
      fee,
      method: selectedMethod.name,
      accountNumber,
      accountName: accountName.trim(),
      status: 'pending',
      reference: ref,
      instant: false
    }, 5, () => generateCustomId(startId.withdraw));

    const userAfter = await User.findById(req.session.userId);
    wd.balanceAfter = userAfter.balance;
    await wd.save();

    if (botManager) {
      const user = await User.findById(req.session.userId).lean();
      botManager.notifyWithdrawRequest(wd, user);
      botManager.logChannelWdRequest(wd, user).catch(() => {});
    }
    req.session.successMsg = 'Penarikan berhasil diajukan dan sedang diproses.';
  } catch (err) {
    await User.findByIdAndUpdate(req.session.userId, { $inc: { balance: totalDeduct } });
    req.session.errorMsg = 'Gagal memproses penarikan. Silakan coba lagi.';
    console.error(err);
    if (botManager) botManager.notifyError('/withdraw/request', err.message);
  }
  res.redirect('/withdraw');
});

app.post('/withdraw/instant', isAuth, async (req, res) => {
  const settings = res.locals.settings;
  const { amount, methodCode, destination, accountName } = req.body;
  if (!methodCode || !destination || !accountName || !accountName.trim() || !amount) { req.session.errorMsg = 'Harap lengkapi semua field termasuk nama e-wallet.'; return res.redirect('/withdraw'); }
  const amt = parseInt(amount);
  if (isNaN(amt) || amt <= 0) { req.session.errorMsg = 'Nominal tidak valid.'; return res.redirect('/withdraw'); }

  const usingXendit = settings.paymentGateway === 'xendit';
  if (manualOnlyGateways.includes(settings.paymentGateway)) {
    req.session.errorMsg = 'Withdraw instan tidak tersedia untuk gateway aktif saat ini. Silakan gunakan penarikan manual.';
    return res.redirect('/withdraw');
  }
  if (settings.withdrawHolidayManualOnly && isWithdrawHoliday(settings)) {
    req.session.errorMsg = 'Hari ini libur penarikan otomatis. Silakan gunakan penarikan manual.';
    return res.redirect('/withdraw');
  }

  const method = (settings.instantWithdrawMethods || []).find(m => m.code === methodCode && m.active);
  if (!method) { req.session.errorMsg = 'Metode withdraw instan tidak tersedia.'; return res.redirect('/withdraw'); }
  if (amt < method.minAmount) { 
    req.session.errorMsg = `Minimal penarikan instan ${method.name} adalah Rp ${method.minAmount.toLocaleString('id-ID')}`; 
    return res.redirect('/withdraw'); 
  }
  const maxInstant = method.maxAmount || 1000000;
  if (amt > maxInstant) {
    req.session.errorMsg = `Maksimal penarikan instan ${method.name} adalah Rp ${maxInstant.toLocaleString('id-ID')}`;
    return res.redirect('/withdraw');
  }
  const fee = method.fee || 0;
  const totalDeduct = amt + fee;
  if (usingXendit) {
    if (!settings.xenditSecretKey) { req.session.errorMsg = 'Fitur withdraw instan Xendit belum dikonfigurasi oleh admin.'; return res.redirect('/withdraw'); }
  } else if (!settings.h2hIdMerchant || !settings.h2hPin || !settings.h2hPassword) {
    req.session.errorMsg = 'Fitur withdraw instan belum dikonfigurasi oleh admin.'; return res.redirect('/withdraw');
  }
  const updatedUser = await User.findOneAndUpdate(
    { _id: req.session.userId, balance: { $gte: totalDeduct } },
    { $inc: { balance: -totalDeduct } },
    { new: true }
  );
  if (!updatedUser) { req.session.errorMsg = 'Saldo tidak cukup (termasuk biaya admin Rp ' + fee.toLocaleString('id-ID') + ')'; return res.redirect('/withdraw'); }
  const ref = 'W' + Date.now().toString(36).toUpperCase();
  try {
    if (usingXendit) {
      await createXenditPayout(ref, amt, method.code, destination, settings);
    } else {
      const h2hUrl = `https://h2h.okeconnect.com/trx?memberID=${settings.h2hIdMerchant}&product=${method.code}&dest=${destination}&qty=${amt}&refID=${ref}&pin=${settings.h2hPin}&password=${settings.h2hPassword}`;
      await axios.get(h2hUrl, { timeout: 15000 });
    }
    const wd = await createWithRetry(Transaction, {
      _id: generateCustomId(startId.withdraw),
      userId: req.session.userId,
      type: 'withdraw',
      amount: amt,
      fee,
      method: method.name,
      methodCode: method.code,
      accountNumber: destination,
      accountName: accountName.trim(),
      instant: true,
      destination,
      h2hRefId: ref,
      gateway: settings.paymentGateway,
      status: 'pending'
    }, 5, () => generateCustomId(startId.withdraw));

    const userAfter = await User.findById(req.session.userId);
    wd.balanceAfter = userAfter.balance;
    await wd.save();

    if (botManager) {
      const userForLog = await User.findById(req.session.userId).lean();
      if (userForLog) botManager.logChannelWdProcessed(wd, userForLog).catch(() => {});
    }
    req.session.successMsg = 'Permintaan withdraw instan sedang diproses. Silakan cek status secara berkala.';
  } catch (err) {
    await User.findByIdAndUpdate(req.session.userId, { $inc: { balance: totalDeduct } });
    console.error('Withdraw instan request error:', err.response?.data || err.message);
    req.session.errorMsg = 'Gagal mengirim permintaan withdraw instan. Saldo dikembalikan.';
    if (botManager) botManager.notifyError('/withdraw/instant (request)', err.response?.data?.message || err.message);
  }
  res.redirect('/withdraw');
});

// ================== INSTANT WITHDRAW CHECKER ==================
async function checkXenditPayoutStatus(wd, settings) {
  const { data } = await xenditClient(settings).get(`/v3/payouts?reference_id=${encodeURIComponent(wd.h2hRefId)}`);
  const payout = Array.isArray(data?.data) ? data.data[0] : null;
  return payout?.status || null;
}

async function checkInstantWithdrawals() {
  try {
    const settings = await getSettings();

    if (settings.xenditSecretKey) {
      const pendingXendit = await Transaction.find({ type: 'withdraw', instant: true, status: 'pending', gateway: 'xendit' });
      for (const wd of pendingXendit) {
        try {
          const status = await checkXenditPayoutStatus(wd, settings);
          if (status === 'SUCCEEDED') await succeedInstantWithdrawal(wd, 'Berhasil dikirim via Xendit');
          else if (status === 'FAILED') await rejectInstantWithdrawal(wd, 'Payout Xendit gagal', status);
        } catch (err) {
          console.error('Cek payout Xendit error:', err.response?.data || err.message);
          if (botManager) botManager.notifyError('checkInstantWithdrawals (xendit)', err.response?.data?.message || err.message);
        }
      }
    }

    if (!settings.h2hIdMerchant) return;

    const pendingInstants = await Transaction.find({
      type: 'withdraw',
      instant: true,
      status: 'pending',
      gateway: { $ne: 'xendit' }
    });

    for (const wd of pendingInstants) {
      const h2hUrl = `https://h2h.okeconnect.com/trx?memberID=${settings.h2hIdMerchant}&product=${wd.methodCode}&dest=${wd.destination}&qty=${wd.amount}&refID=${wd.h2hRefId}&pin=${settings.h2hPin}&password=${settings.h2hPassword}&check=1`;

      try {
        const response = await axios.get(h2hUrl, { timeout: 15000 });

const responseText = (
  typeof response.data === "string"
    ? response.data
    : JSON.stringify(response.data)
).toLowerCase();

if (responseText.includes("status sukses") || responseText == "ok") {
  await succeedInstantWithdrawal(wd, "Berhasil Dikirim");
  continue;
}
if (responseText.includes("saldo kamu kurang") || responseText.includes("gagal. ip tidak sesuai") || responseText.includes("tidak ada transaksi tujuan")) {
  await rejectInstantWithdrawal(wd, "Terjadi kesalahan sistem", responseText);
  console.log(`Err WD: ${responseText}`)
  continue;
}
if (responseText.includes("nomor hp tidak benar")) {
  await rejectInstantWithdrawal(wd, "Nomor ewallet tidak valid");
  continue;
}
console.log(`Log WD: ${responseText}`)
continue;

      } catch (err) {
        console.error(`Cek status WD instan ${wd._id} gagal:`, err.message);
      }
    }
  } catch (err) {
    console.error("checkInstantWithdrawals error:", err);
    if (botManager) {
      botManager.notifyError("checkInstantWithdrawals", err.message);
    }
  }
}

async function succeedInstantWithdrawal(wd, responseText) {
  wd.status = 'success'; wd.completedAt = new Date(); wd.h2hResponse = responseText; await wd.save();
  if (botManager) {
    const user = await User.findById(wd.userId).lean();
    botManager.notifyInstantWithdraw(wd, user);
  }
}
async function rejectInstantWithdrawal(wd, reason, err) {
  wd.status = 'rejected'; wd.adminNote = reason; wd.completedAt = new Date();
  await User.findByIdAndUpdate(wd.userId, { $inc: { balance: wd.amount + wd.fee } });
  const userAfter = await User.findById(wd.userId);
  wd.balanceAfter = userAfter.balance;
  await wd.save();
  if (botManager) {
    const user = await User.findById(wd.userId).lean();
    botManager.notifyInstantWithdraw(wd, user, true, err);
    if (user) botManager.logChannelWdRejected(wd, user, reason).catch(() => {});
  }
}

// ================== MUTASI CHECKER ==================
let checkerInterval;

const providerGateways = ['pakasir', 'xendit', 'midtrans', 'casaku', 'klikqris', 'shopeepay'];
const providerCheckers = { pakasir: checkPakasirStatus, xendit: checkXenditStatus, midtrans: checkMidtransStatus, casaku: checkCasakuStatus, klikqris: checkKlikqrisStatus, shopeepay: checkShopeePayStatus };
const providerLastCheck = new Map();

async function markDepositPaid(dep, settings, extra = {}) {
  const claimed = await Transaction.findOneAndUpdate(
    { _id: dep._id, type: 'deposit', status: 'pending' },
    { status: 'paid', completedAt: new Date(), ...extra },
    { new: true }
  );
  if (!claimed) return null;
  await creditDepositAmount(claimed, settings);
  if (botManager) {
    const fresh = await Transaction.findById(claimed._id).lean();
    const user = await User.findById(claimed.userId).lean();
    if (user) botManager.notifyDeposit(fresh || claimed, user);
  }
  return claimed;
}

async function verifyProviderDeposit(dep, settings) {
  const checker = providerCheckers[dep.gateway];
  if (!checker || dep.status !== 'pending') return false;
  const paid = await checker(dep, settings);
  if (!paid) return false;
  return !!(await markDepositPaid(dep, settings));
}

async function checkMutasi() {
  try {
    const settings = await getSettings();
    const now = new Date();
    await checkInstantWithdrawals();

    // Tandai expired satu per satu agar bisa dikirim log "DEPOSIT EXPIRED"
    const toExpire = await Transaction.find({ type: 'deposit', status: 'pending', expiredAt: { $lt: now } }).lean();
    for (const d of toExpire) {
      try {
        const expired = await Transaction.findOneAndUpdate(
          { _id: d._id, type: 'deposit', status: 'pending' },
          { status: 'expired' },
          { new: true }
        );
        if (expired && botManager) {
          const owner = await User.findById(expired.userId).lean();
          const payload = expired.toObject ? expired.toObject() : expired;
          if (owner) botManager.notifyDepositCancelled(payload, owner, 'expired').catch(() => {});
        }
      } catch (e) {
        console.error('Set expired gagal:', e.message);
      }
    }

    await Transaction.deleteMany({
      type: 'deposit',
      status: 'expired',
      expiredAt: { $lt: new Date(Date.now() - 30 * 60 * 1000) }
    });

    const pendingDeposits = await Transaction.find({ type: 'deposit', status: 'pending' }).lean();
    const legacyDeposits = pendingDeposits.filter(d => !providerGateways.includes(d.gateway));
    const providerDeposits = pendingDeposits.filter(d => providerGateways.includes(d.gateway));
    const expiredMinutes = settings.qrisExpiredMinutes || 30;

    const runLegacyMutasi = async () => {
    if (settings.paymentGateway === 'orderkuota') {
      if (!settings.orderkuotaDomain || !settings.orderkuotaApiKey) return;
      const mutasiUrl = `https://${settings.orderkuotaDomain}/?action=mutasiqr&apikey=${settings.orderkuotaApiKey}&username=${settings.orderkuotaUsername}&token=${settings.orderkuotaToken}`;
      try {
        const resp = await axios.get(mutasiUrl);
        const data = resp.data;
        if (!data.status || !data.result?.success || !Array.isArray(data.result.results)) return;
        const results = data.result.results;
        const usedMutationIds = await Transaction.find({ type: 'deposit', mutationId: { $ne: null } }).distinct('mutationId');
        const availableMutations = results.filter(tx => tx.status === 'IN' && !usedMutationIds.includes(String(tx.id)));

        for (const dep of legacyDeposits) {
          const matched = availableMutations.find(tx => {
            const nominal = parseInt(String(tx.kredit).replace(/\./g, ''));
            if (nominal !== dep.total) return false;
            const rawDateString = tx.tanggal || tx.created_at || tx.createdAt || tx.date || tx.datetime || tx.tanggal;
            if (!rawDateString) return false;
            let mutationTime;
            if (rawDateString.includes('/')) {
              const [datePart, timePart] = rawDateString.split(' ');
              const [day, month, year] = datePart.split('/');
              mutationTime = new Date(`${year}-${month}-${day}T${timePart}+07:00`);
            } else {
              mutationTime = new Date(rawDateString);
            }
            if (isNaN(mutationTime.getTime())) return false;
            const diffMinutes = Math.abs(mutationTime.getTime() - dep.createdAt.getTime()) / 1000 / 60;
            return diffMinutes <= expiredMinutes;
          });
          if (!matched) continue;

          await Transaction.findByIdAndUpdate(dep._id, { status: 'paid', mutationId: String(matched.id), completedAt: new Date() });
          await creditDepositAmount(dep, settings);

          if (botManager) { const user = await User.findById(dep.userId).lean(); if (user) botManager.notifyDeposit(dep, user); }
          const idx = availableMutations.findIndex(tx => String(tx.id) === String(matched.id));
          if (idx !== -1) availableMutations.splice(idx, 1);
        }
      } catch (err) {
        console.error('Orderkuota Mutasi error:', err.message);
        if (botManager) botManager.notifyError('checkMutasi (orderkuota)', err.message);
      }
    } else {
      if (!settings.gopayToken) return;
      const gopayBase = settings.gopayDomain || 'gomerch.vercel.app';
      const apiUrl = `https://${gopayBase}/api/history?token=${encodeURIComponent(settings.gopayToken)}`;
      try {
        const data = await callGopayApiWithRetry(apiUrl);
        if (!data.success || !Array.isArray(data.data)) return;
        const mutations = data.data.filter(tx => tx.status === 'success');
        const usedMutationIds = await Transaction.find({ type: 'deposit', mutationId: { $ne: null } }).distinct('mutationId');
        const availableMutations = mutations.filter(tx => !usedMutationIds.includes(String(tx.id)));
        for (const dep of legacyDeposits) {
          const match = availableMutations.find(tx => {
            if (tx.amount !== dep.total) return false;
            const txTime = new Date(tx.time);
            if (isNaN(txTime.getTime())) return false;
            const diffMinutes = Math.abs(txTime.getTime() - dep.createdAt.getTime()) / 1000 / 60;
            return diffMinutes <= expiredMinutes;
          });
          if (!match) continue;
          await Transaction.findByIdAndUpdate(dep._id, { status: 'paid', mutationId: String(match.id), completedAt: new Date() });
          await creditDepositAmount(dep, settings);
          if (botManager) { const user = await User.findById(dep.userId).lean(); if (user) botManager.notifyDeposit(dep, user); }
          const idx = availableMutations.findIndex(tx => String(tx.id) === String(match.id));
          if (idx !== -1) availableMutations.splice(idx, 1);
        }
      } catch (err) { console.error('Mutasi error:', err.response?.data || err.message); if (botManager) botManager.notifyError('checkMutasi', err.response?.data?.error || err.message); }
    }
    };
    if (legacyDeposits.length > 0) await runLegacyMutasi();

    for (const dep of providerDeposits) {
      try {
        await verifyProviderDeposit(dep, settings);
      } catch (err) {
        console.error(`Cek status ${dep.gateway} error:`, err.response?.data || err.message);
        if (botManager) botManager.notifyError(`checkMutasi (${dep.gateway})`, err.response?.data?.message || err.message);
      }
    }
  } catch (err) { console.error('Mutasi error:', err.response?.data || err.message); if (botManager) botManager.notifyError('checkMutasi global', err.message); }
}

async function updateStatsOnStartup() {
  const [depositAgg, withdrawAgg, totalUsers, totalTrx, balanceAgg] = await Promise.all([
    Transaction.aggregate([{ $match: { type: 'deposit', status: 'paid' } }, { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalFee: { $sum: '$fee' } } }]),
    Transaction.aggregate([{ $match: { type: 'withdraw', status: 'success' } }, { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalFee: { $sum: '$fee' } } }]),
    User.countDocuments({ role: 'user' }),
    Transaction.countDocuments(),
    User.aggregate([{ $match: { role: 'user' } }, { $group: { _id: null, totalBalance: { $sum: '$balance' } } }])
  ]);
  await Stats.deleteMany({});
  await Stats.create({
    totalDepositAmount: depositAgg[0]?.totalAmount || 0,
    totalDepositFee: depositAgg[0]?.totalFee || 0,
    totalWithdrawAmount: withdrawAgg[0]?.totalAmount || 0,
    totalWithdrawFee: withdrawAgg[0]?.totalFee || 0,
    totalUsers,
    totalTransactions: totalTrx,
    totalUserBalance: balanceAgg[0]?.totalBalance || 0
  });
}

function startChecker() {
  if (checkerInterval) clearInterval(checkerInterval);
  getSettings().then(s => { checkerInterval = setInterval(checkMutasi, s.checkInterval * 1000); checkMutasi(); });
}

if (!ON_VERCEL) setTimeout(async () => { await updateStatsOnStartup(); startChecker(); await releaseLegacyPendingBalances(); }, 2000);

// ================== PUBLIC PAYMENT PAGE ==================
app.get('/payment/:id', async (req, res) => {
  try {
    const transaction = await Transaction.findById(req.params.id).populate('userId', 'username projectName callbackUrl merchantLogoUrl');
    if (!transaction || transaction.type !== 'deposit') return res.status(404).send('Invoice tidak ditemukan');
    const settings = await getSettings();
    res.render('payment', {
      invoice: transaction,
      settings,
      projectName: transaction.userId?.projectName || '',
      callbackUrl: transaction.userId?.callbackUrl || '',
      merchantLogoUrl: transaction.userId?.merchantLogoUrl || ''
    });
  } catch (err) {
    console.error('Payment page error:', err);
    res.status(500).send('Terjadi kesalahan server');
  }
});

app.get('/payment/status/:id', async (req, res) => {
  try {
    let transaction = await Transaction.findById(req.params.id);
    if (!transaction) return res.status(404).json({ error: 'Invoice tidak ditemukan' });
    if (transaction.status === 'pending' && providerGateways.includes(transaction.gateway)) {
      const last = providerLastCheck.get(String(transaction._id)) || 0;
      if (Date.now() - last > 5000) {
        if (providerLastCheck.size > 5000) providerLastCheck.clear();
        providerLastCheck.set(String(transaction._id), Date.now());
        try {
          await verifyProviderDeposit(transaction.toObject(), await getSettings());
          transaction = await Transaction.findById(req.params.id);
        } catch (e) {
          console.error('Payment status check error:', e.response?.data || e.message);
        }
      }
    }
    res.json({ status: transaction.status });
  } catch (err) {
    console.error('Payment status error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server' });
  }
});

async function cancelDepositById(id, ownerId) {
  const filter = { _id: id, type: 'deposit' };
  if (ownerId) filter.userId = ownerId;
  const dep = await Transaction.findOne(filter);
  if (!dep) return { ok: false, code: 404, error: 'Invoice tidak ditemukan' };
  if (dep.status !== 'pending') {
    return { ok: false, code: 400, error: `Invoice berstatus ${dep.status} tidak bisa dibatalkan`, status: dep.status };
  }

  if (providerGateways.includes(dep.gateway)) {
    try {
      const settings = await getSettings();
      const alreadyPaid = await verifyProviderDeposit(dep.toObject(), settings);
      if (alreadyPaid) return { ok: false, code: 400, error: 'Invoice sudah dibayar dan tidak bisa dibatalkan', status: 'paid' };
    } catch (e) {
      console.error('Cek status sebelum batal error:', e.response?.data || e.message);
    }
  }

  const cancelled = await Transaction.findOneAndUpdate(
    { _id: dep._id, type: 'deposit', status: 'pending' },
    { status: 'cancelled', adminNote: 'Dibatalkan dari website' },
    { new: true }
  );
  if (!cancelled) {
    const latest = await Transaction.findById(dep._id).lean();
    return { ok: false, code: 400, error: `Invoice berstatus ${latest?.status || 'tidak diketahui'} tidak bisa dibatalkan`, status: latest?.status };
  }

  providerLastCheck.delete(String(cancelled._id));
  if (cancelled.gateway === 'pakasir') {
    getSettings()
      .then(settings => cancelPakasirTransaction(cancelled, settings))
      .catch(e => console.error('Pakasir cancel error:', e.response?.data || e.message));
  }
  const owner = await User.findById(cancelled.userId).lean();
  if (botManager && owner) botManager.notifyDepositCancelled(cancelled, owner, 'cancelled').catch(() => {});
  sendWebhook(owner, 'deposit.cancelled', { invoice_id: cancelled._id, amount: cancelled.amount, fee: cancelled.fee, total: cancelled.total, status: 'cancelled' });
  return { ok: true, deposit: cancelled };
}

app.post('/payment/cancel/:id', async (req, res) => {
  try {
    const result = await cancelDepositById(req.params.id, null);
    if (!result.ok) return res.status(result.code).json({ success: false, error: result.error, status: result.status });
    res.json({ success: true, status: 'cancelled' });
  } catch (err) {
    console.error('Payment cancel error:', err);
    res.status(500).json({ success: false, error: 'Terjadi kesalahan server' });
  }
});

app.post('/invoice/cancel/:id', isAuth, async (req, res) => {
  try {
    const result = await cancelDepositById(req.params.id, req.session.userId);
    if (!result.ok) return res.status(result.code).json({ success: false, error: result.error, status: result.status });
    res.json({ success: true, status: 'cancelled' });
  } catch (err) {
    console.error('Invoice cancel error:', err);
    res.status(500).json({ success: false, error: 'Terjadi kesalahan server' });
  }
});

// ================== ADMIN ROUTES ==================
app.get('/admin/dashboard', isAuth, isAdmin, async (req, res) => {
  const stats = await computeStats();
  const withdrawals = await Transaction.find({ type: 'withdraw', instant: false }).populate('userId', 'username email').sort({ createdAt: -1 }).lean();
  res.render('admin_dashboard', { stats, withdrawals });
});

app.get('/admin/users', isAuth, isAdmin, async (req, res) => {
  const search = req.query.search || '';
  const filter = { role: 'user' };
  if (search) filter.$or = [{ email: { $regex: search, $options: 'i' } }, { username: { $regex: search, $options: 'i' } }];
  const users = await User.find(filter).sort({ balance: -1 }).lean();
  res.render('admin_users', { users, search });
});

app.get('/admin/users/:id/edit', isAuth, isAdmin, async (req, res) => {
  const targetUser = await User.findById(req.params.id).lean();
  if (!targetUser) return res.status(404).send('Tidak ditemukan');
  res.render('admin_user_edit', { users: targetUser });
});

app.post('/admin/users/:id/edit', isAuth, isAdmin, async (req, res) => {
  const { username, email, password, balance, suspended, projectName, callbackUrl, merchantLogoUrl } = req.body;

  if (username) {
    if (!/^[a-zA-Z0-9]+$/.test(username)) { req.session.errorMsg = 'Username hanya boleh berisi huruf dan angka (tanpa spasi atau simbol)'; return res.redirect(`/admin/users/${req.params.id}/edit`); }
    if (username.length > 15) { req.session.errorMsg = 'Username maksimal 15 karakter'; return res.redirect(`/admin/users/${req.params.id}/edit`); }
  }

  let finalProjectName = '';
  if (projectName !== undefined) {
    let trimmed = projectName.trim();
    if (trimmed.length > 25) trimmed = trimmed.substring(0, 25);
    finalProjectName = trimmed;
  }

  let finalCallbackUrl = '';
  if (callbackUrl !== undefined) {
    const trimmedUrl = callbackUrl.trim();
    if (trimmedUrl === '') {
      finalCallbackUrl = '';
    } else {
      try {
        const parsed = new URL(trimmedUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
        finalCallbackUrl = trimmedUrl;
      } catch (err) {
        req.session.errorMsg = 'Callback URL tidak valid. Gunakan URL lengkap (https://...).';
        return res.redirect(`/admin/users/${req.params.id}/edit`);
      }
    }
  }

  let finalMerchantLogoUrl = '';
  if (merchantLogoUrl !== undefined) {
    const trimmedLogo = merchantLogoUrl.trim();
    if (trimmedLogo === '') {
      finalMerchantLogoUrl = '';
    } else {
      try {
        new URL(trimmedLogo);
        finalMerchantLogoUrl = trimmedLogo;
      } catch (err) {
        req.session.errorMsg = 'URL Logo tidak valid. Gunakan URL lengkap (https://...).';
        return res.redirect(`/admin/users/${req.params.id}/edit`);
      }
    }
  }

  const upd = {
    username: username?.toLowerCase(),
    email,
    balance: parseInt(balance) || 0,
    suspended: suspended === 'on',
    projectName: finalProjectName,
    callbackUrl: finalCallbackUrl,
    merchantLogoUrl: finalMerchantLogoUrl
  };
  if (!upd.username) delete upd.username;
  if (password && password.trim()) upd.password = hashPassword(password);
  try {
    await User.findByIdAndUpdate(req.params.id, upd, { runValidators: true });
    req.session.successMsg = 'Data pengguna berhasil diperbarui';
    res.redirect('/admin/users');
  } catch (err) {
    if (err.code === 11000) req.session.errorMsg = 'Username atau email sudah digunakan oleh pengguna lain';
    else if (err.name === 'ValidationError') req.session.errorMsg = Object.values(err.errors).map(e => e.message).join(', ');
    else req.session.errorMsg = 'Gagal memperbarui data pengguna';
    if (botManager) botManager.notifyError('/admin/users/edit', err.message);
    res.redirect(`/admin/users/${req.params.id}/edit`);
  }
});

app.post('/admin/users/:id/delete', isAuth, isAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const userToDelete = await User.findById(userId);
    if (!userToDelete) { req.session.errorMsg = 'User tidak ditemukan.'; return res.redirect('/admin/users'); }
    if (userToDelete.role === 'admin') { req.session.errorMsg = 'Tidak dapat menghapus akun admin.'; return res.redirect('/admin/users'); }
    await Transaction.deleteMany({ userId });
    await ApiKey.deleteMany({ userId });
    await User.findByIdAndDelete(userId);
    req.session.successMsg = 'User berhasil dihapus beserta seluruh data terkait.';
    res.redirect('/admin/users');
  } catch (err) { console.error(err); if (botManager) botManager.notifyError('/admin/users/delete', err.message); req.session.errorMsg = 'Gagal menghapus user.'; res.redirect('/admin/users'); }
});

app.post('/admin/transactions/:id/edit', isAuth, isAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ success: false, error: 'Status baru diperlukan.' });

    const transaction = await Transaction.findById(req.params.id);
    if (!transaction || transaction.type !== 'deposit')
      return res.status(404).json({ success: false, error: 'Transaksi deposit tidak ditemukan.' });

    const prevStatus = transaction.status;
    const allowedMap = {
      pending: ['paid', 'expired'],
      paid: ['expired'],
      expired: ['paid']
    };
    const allowedStatuses = allowedMap[prevStatus] || [];
    if (!allowedStatuses.includes(status))
      return res.status(400).json({ success: false, error: 'Perubahan status tidak diizinkan.' });

    const userId = transaction.userId;
    const amount = transaction.amount;
    if (status === 'paid') {
      if (prevStatus !== 'paid') {
        await User.findByIdAndUpdate(userId, { $inc: { balance: amount } });
        const userAfter = await User.findById(userId);
        transaction.balanceAfter = userAfter.balance;
      }
      transaction.completedAt = new Date();
    } else if (status === 'expired') {
      if (prevStatus === 'paid') {
        await User.findByIdAndUpdate(userId, { $inc: { balance: -amount } });
        const userAfter = await User.findById(userId);
        transaction.balanceAfter = userAfter.balance;
      }
    }

    transaction.status = status;
    await transaction.save();
    if (status === 'paid' && botManager) {
      const user = await User.findById(userId).lean();
      if (user) {
        await botManager.notifyDeposit(transaction, user);
      }
    }

    return res.json({ success: true, message: `Status berhasil diubah menjadi ${status}.` });
  } catch (err) {
    console.error('Edit deposit status error:', err);
    if (botManager) botManager.notifyError('/admin/transactions/edit', err.message);
    return res.status(500).json({ success: false, error: 'Terjadi kesalahan server.' });
  }
});

// /admin/withdraw dinonaktifkan — semua approve/reject WD dilakukan via Bot Telegram
app.get('/admin/withdraw', isAuth, isAdmin, (req, res) => {
  req.session.errorMsg = 'Kelola Withdraw telah dipindahkan ke Bot Telegram. Gunakan bot untuk approve/reject WD.';
  res.redirect('/admin/dashboard');
});
app.post('/admin/withdraw/success/:id', isAuth, isAdmin, (req, res) => {
  req.session.errorMsg = 'Kelola Withdraw telah dipindahkan ke Bot Telegram.';
  res.redirect('/admin/dashboard');
});
app.post('/admin/withdraw/reject/:id', isAuth, isAdmin, (req, res) => {
  req.session.errorMsg = 'Kelola Withdraw telah dipindahkan ke Bot Telegram.';
  res.redirect('/admin/dashboard');
});

app.get('/admin/transactions', isAuth, isAdmin, async (req, res) => {
  const search = req.query.search || '';
  let filter = {};
  if (search) {
    const users = await User.find({ $or: [{ email: { $regex: search, $options: 'i' } }, { username: { $regex: search, $options: 'i' } }] }).select('_id');
    filter = { $or: [{ userId: { $in: users.map(u => u._id) } }, { reference: { $regex: search, $options: 'i' } }] };
  }
  const transactions = await Transaction.find(filter).populate('userId', 'username email').sort({ createdAt: -1 }).lean();
  res.render('admin_transactions', { transactions, search });
});

app.get('/admin/account', isAuth, isAdmin, async (req, res) => {
  const admin = await User.findById(req.session.userId).lean();
  res.render('admin_account', { admin });
});

app.post('/admin/account', isAuth, isAdmin, async (req, res) => {
  const { username, password, newPassword } = req.body;
  const admin = await User.findById(req.session.userId).lean();
  if (!password || !verifyPassword(password, admin.password)) { req.session.errorMsg = 'Password saat ini salah'; return res.redirect('/admin/account'); }
  if (username && username !== admin.username) {
    if (!/^[a-zA-Z0-9]+$/.test(username)) { req.session.errorMsg = 'Username hanya boleh berisi huruf dan angka (tanpa spasi atau simbol)'; return res.redirect('/admin/account'); }
    if (username.length > 15) { req.session.errorMsg = 'Username maksimal 15 karakter'; return res.redirect('/admin/account'); }
    const exist = await User.findOne({ username: username.toLowerCase(), _id: { $ne: admin._id } });
    if (exist) { req.session.errorMsg = 'Username sudah digunakan oleh pengguna lain'; return res.redirect('/admin/account'); }
  }
  try {
    const update = {};
    if (username && username !== admin.username) update.username = username.toLowerCase();
    if (newPassword && newPassword.trim()) update.password = hashPassword(newPassword);
    if (Object.keys(update).length > 0) { await User.findByIdAndUpdate(req.session.userId, update); req.session.successMsg = 'Data akun berhasil diperbarui'; }
    else req.session.errorMsg = 'Tidak ada perubahan yang dilakukan';
  } catch (e) { if (botManager) botManager.notifyError('/admin/account', e.message); req.session.errorMsg = 'Gagal memperbarui akun'; }
  res.redirect('/admin/account');
});

// Pengaturan admin sekarang dikelola lewat Bot Telegram (/pengaturan).
// Halaman ini hanya menampilkan status bot & petunjuk.
app.get('/admin/settings', isAuth, isAdmin, async (req, res) => {
  const settings = await getSettings();
  const botStatus = botManager ? (botManager.isRunning() ? 'Running' : 'Stopped') : 'Not initialized';
  const botUsername = botManager && botManager.botUsername ? botManager.botUsername : '';
  res.render('admin_settings', { settings, botStatus, botUsername });
});

// ================== PUBLIC API / DOCS ==================
app.get('/docs', async (req, res) => {
  let userApiKey = '';
  if (req.session.userId) { const key = await ApiKey.findOne({ userId: req.session.userId }); if (key) userApiKey = key.key; }
  res.render('docs', { userApiKey });
});

app.get('/privacy-policy', async (req, res) => res.render('privacy_policy'));
app.get('/terms-of-service', async (req, res) => res.render('terms_of_service'));

// ================== API AUTH MIDDLEWARE ==================
async function apiAuth(req, res, next) {
  const apiKey = req.headers['x-api-key'] || req.query.api_key || req.query.apikey;
  if (!apiKey) return res.status(401).json({ error: 'API key diperlukan' });
  const keyDoc = await ApiKey.findOne({ key: apiKey });
  if (!keyDoc) return res.status(401).json({ error: 'API key tidak valid' });
  req.apiUser = keyDoc.userId;
  next();
}

// ================== API ROUTES ==================
app.get('/api/balance', ApiLimiter, apiAuth, async (req, res) => {
  const user = await User.findById(req.apiUser);
  if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });
  res.json({ username: user.username, email: user.email, balance: user.balance });
});

app.get('/api/invoice', ApiLimiter, apiAuth, async (req, res) => {
  try {
    const settings = await getSettings();
    const amount = parseInt(req.query.amount);
    if (isNaN(amount) || amount < settings.minDeposit || amount > 1_000_000) {
      const message = isNaN(amount)
        ? 'Jumlah deposit tidak valid'
        : amount < settings.minDeposit
          ? `Minimal deposit Rp ${settings.minDeposit.toLocaleString('id-ID')}`
          : 'Maksimal deposit Rp 1.000.000';
      return res.status(400).json({ error: message });
    }
    const deposit = await createDepositTransaction(req.apiUser, amount, settings);
    const user = await User.findById(req.apiUser).lean();
    const payment_link = `${req.protocol}://${req.get('host')}/payment/${deposit._id}`;
    return res.json({
      success: true,
      invoice_id: deposit._id,
      amount: deposit.amount,
      fee: deposit.fee,
      total: deposit.total,
      qris_image: deposit.qris_image,
      payment_link,
      expired_at: deposit.expiredAt,
      callback_url: user.callbackUrl || ''
    });
  } catch (e) { console.error('API create invoice error:', e.message); if (botManager) botManager.notifyError('/api/invoice', e.message); return res.status(400).json({ error: e.message }); }
});

app.get('/api/invoice/status', ApiLimiter, apiAuth, async (req, res) => {
  const invoiceId = req.query.id || req.query.invoice_id;
  if (!invoiceId) return res.status(400).json({ error: 'Invoice ID diperlukan' });
  const deposit = await Transaction.findOne({ _id: invoiceId, type: 'deposit' });
  if (!deposit || deposit.userId.toString() !== req.apiUser.toString()) return res.status(404).json({ error: 'Invoice tidak ditemukan' });
  const payment_link = `${req.protocol}://${req.get('host')}/payment/${deposit._id}`;

  const response = {
    invoice_id: deposit._id,
    amount: deposit.amount,
    fee: deposit.fee,
    total: deposit.total,
    status: deposit.status,
    qris_image: deposit.qris_image,
    payment_link,
    expired_at: deposit.expiredAt,
    created_at: deposit.createdAt
  };

  if (deposit.status === 'paid' || deposit.status === 'success') {
    response.balance_after = deposit.balanceAfter || null;
    response.completed_at = deposit.completedAt;
  }

  res.json(response);
});

async function apiCancelInvoice(req, res) {
  try {
    const invoiceId = req.query.id || req.query.invoice_id || req.body?.id || req.body?.invoice_id;
    if (!invoiceId) return res.status(400).json({ success: false, error: 'Invoice ID diperlukan' });
    const result = await cancelDepositById(String(invoiceId), req.apiUser);
    if (!result.ok) return res.status(result.code).json({ success: false, error: result.error, status: result.status });
    return res.json({
      success: true,
      invoice_id: result.deposit._id,
      amount: result.deposit.amount,
      fee: result.deposit.fee,
      total: result.deposit.total,
      status: 'cancelled'
    });
  } catch (e) {
    console.error('API cancel invoice error:', e.message);
    if (botManager) botManager.notifyError('/api/invoice/cancel', e.message);
    return res.status(500).json({ success: false, error: 'Terjadi kesalahan server' });
  }
}

app.get('/api/invoice/cancel', ApiLimiter, apiAuth, apiCancelInvoice);
app.post('/api/invoice/cancel', ApiLimiter, apiAuth, apiCancelInvoice);

// ================== API WITHDRAW ENDPOINTS ==================
app.get('/api/withdraw/methods', ApiLimiter, apiAuth, async (req, res) => {
  try {
    const settings = await getSettings();
    const manual = (settings.withdrawMethods || []).map(m => ({
      name: m.name,
      method: m.name.toLowerCase(),
      fee: m.fee,
      min: m.min,
      max: m.max || 1000000
    }));
    const instant = getInstantWithdrawMethods(settings)
      .map(m => ({
        name: m.name,
        method: m.name.toLowerCase(),
        fee: m.fee,
        min: m.minAmount,
        max: m.maxAmount || 1000000
      }));
    res.json({ manual_methods: manual, instant_methods: instant });
  } catch (e) {
    console.error(e);
    if (botManager) botManager.notifyError('/api/withdraw/methods', e.message);
    res.status(500).json({ error: 'Gagal memuat metode withdraw' });
  }
});

app.get('/api/withdraw', ApiLimiter, apiAuth, async (req, res) => {
  try {
    const settings = await getSettings();
    const { amount, method, account_number, instant } = req.query;

    if (!amount || !method) return res.status(400).json({ error: 'amount dan method diperlukan' });

    const amt = parseInt(amount);
    if (isNaN(amt) || amt <= 0) return res.status(400).json({ error: 'amount tidak valid' });

    const isInstant = instant == true || instant == 'true';
    const userId = req.apiUser;

    if (isInstant) {
      if (!account_number) return res.status(400).json({ error: 'account_number diperlukan untuk instant withdrawal' });

      if (manualOnlyGateways.includes(settings.paymentGateway)) {
        return res.status(400).json({ error: 'Withdraw instan tidak tersedia untuk gateway aktif saat ini.' });
      }
      if (settings.withdrawHolidayManualOnly && isWithdrawHoliday(settings)) {
        return res.status(400).json({ error: 'Hari ini libur penarikan otomatis. Gunakan penarikan manual.' });
      }

      const usingXendit = settings.paymentGateway === 'xendit';
      const methodLower = method.toLowerCase();
      const instantMethod = (settings.instantWithdrawMethods || []).find(
        m => m.name.toLowerCase() === methodLower && m.active
      );

      if (!instantMethod) return res.status(400).json({ error: 'Metode instant withdrawal tidak tersedia atau tidak aktif' });
      if (amt < instantMethod.minAmount) return res.status(400).json({ error: `Minimal penarikan instan ${instantMethod.name} adalah Rp ${instantMethod.minAmount}` });
      const maxInstant = instantMethod.maxAmount || 1000000;
      if (amt > maxInstant) return res.status(400).json({ error: `Maksimal penarikan instan ${instantMethod.name} adalah Rp ${maxInstant}` });

      if (usingXendit) {
        if (!settings.xenditSecretKey) return res.status(400).json({ error: 'Fitur instant withdrawal Xendit belum dikonfigurasi oleh admin.' });
      } else if (!settings.h2hIdMerchant || !settings.h2hPin || !settings.h2hPassword) {
        return res.status(400).json({ error: 'Fitur instant withdrawal belum dikonfigurasi oleh admin.' });
      }

      const fee = instantMethod.fee || 0;
      const totalDeduct = amt + fee;

      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, balance: { $gte: totalDeduct } },
        { $inc: { balance: -totalDeduct } },
        { new: true }
      );

      if (!updatedUser) return res.status(400).json({ error: 'Saldo tidak mencukupi (termasuk biaya admin)' });

      const ref = 'W' + Date.now().toString(36).toUpperCase();

      try {
        if (usingXendit) {
          await createXenditPayout(ref, amt, instantMethod.code, account_number, settings);
        } else {
          const h2hUrl = `https://h2h.okeconnect.com/trx?memberID=${settings.h2hIdMerchant}&product=${instantMethod.code}&dest=${account_number}&qty=${amt}&refID=${ref}&pin=${settings.h2hPin}&password=${settings.h2hPassword}`;
          await axios.get(h2hUrl, { timeout: 15000 });
        }
      } catch (err) {
        await User.findByIdAndUpdate(userId, { $inc: { balance: totalDeduct } });
        console.error('Instant withdraw request error:', err.response?.data || err.message);
        if (botManager) botManager.notifyError('/api/withdraw (instant request)', err.response?.data?.message || err.message);
        return res.status(500).json({ error: 'Gagal memproses permintaan instant withdrawal. Saldo dikembalikan.' });
      }

      const trx = await createWithRetry(Transaction, {
        _id: generateCustomId(startId.withdraw),
        userId,
        type: 'withdraw',
        amount: amt,
        fee,
        method: instantMethod.name,
        methodCode: instantMethod.code,
        accountNumber: account_number,
        instant: true,
        destination: account_number,
        h2hRefId: ref,
        gateway: settings.paymentGateway,
        status: 'pending'
      }, 5, () => generateCustomId(startId.withdraw));

      const userAfter = await User.findById(userId);
      trx.balanceAfter = userAfter.balance;
      await trx.save();

      return res.json({
        success: true,
        message: 'Permintaan withdraw instan sedang diproses.',
        data: {
          id: trx._id,
          amount: trx.amount,
          fee: trx.fee,
          method: trx.method,
          accountNumber: trx.destination,
          status: trx.status,
          created_at: trx.createdAt,
          balance_after: trx.balanceAfter
        }
      });
    }

    // Manual withdrawal
    const manualClosure = manualWithdrawClosure(settings);
    if (manualClosure.closed) return res.status(400).json({ error: manualClosure.message });
    if (!account_number) return res.status(400).json({ error: 'account_number diperlukan untuk manual withdrawal' });

    const methodLower = method.toLowerCase();
    const manualMethod = (settings.withdrawMethods || []).find(
      m => m.name.toLowerCase() === methodLower
    );

    if (!manualMethod) return res.status(400).json({ error: 'Metode penarikan manual tidak valid' });

    const minAmount = manualMethod.min || 0;
    if (minAmount > 0 && amt < minAmount) return res.status(400).json({ error: `Minimal penarikan untuk ${manualMethod.name} adalah Rp ${minAmount}` });
    const maxManual = manualMethod.max || 1000000;
    if (maxManual && amt > maxManual) return res.status(400).json({ error: `Maksimal penarikan untuk ${manualMethod.name} adalah Rp ${maxManual}` });

    const fee = manualMethod.fee || 0;
    const totalDeduct = amt + fee;

    const updatedUser = await User.findOneAndUpdate(
      { _id: userId, balance: { $gte: totalDeduct } },
      { $inc: { balance: -totalDeduct } },
      { new: true }
    );

    if (!updatedUser) return res.status(400).json({ error: 'Saldo tidak mencukupi (termasuk biaya admin)' });

    const ref = 'W' + Date.now().toString(36).toUpperCase();
    const wd = await createWithRetry(Transaction, {
      _id: generateCustomId(startId.withdraw),
      userId,
      type: 'withdraw',
      amount: amt,
      fee,
      method: manualMethod.name,
      accountNumber: account_number,
      status: 'pending',
      reference: ref,
      instant: false
    }, 5, () => generateCustomId(startId.withdraw));

    const userAfter = await User.findById(userId);
    wd.balanceAfter = userAfter.balance;
    await wd.save();

    if (botManager) {
      const user = await User.findById(userId).lean();
      botManager.notifyWithdrawRequest(wd, user);
      botManager.logChannelWdRequest(wd, user).catch(() => {});
    }

    return res.json({
      success: true,
      message: 'Permintaan penarikan berhasil diajukan.',
      data: {
        id: wd._id,
        amount: wd.amount,
        fee: wd.fee,
        method: wd.method,
        account_number: wd.accountNumber,
        status: wd.status,
        created_at: wd.createdAt,
        balance_after: wd.balanceAfter
      }
    });
  } catch (e) {
    console.error('/api/withdraw error:', e);
    if (botManager) botManager.notifyError('/api/withdraw', e.message);
    return res.status(500).json({ error: 'Terjadi kesalahan internal' });
  }
});

app.get('/api/withdraw/status', ApiLimiter, apiAuth, async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'ID withdraw diperlukan' });

    const withdraw = await Transaction.findOne({
      _id: id,
      type: 'withdraw',
      userId: req.apiUser
    });

    if (!withdraw) return res.status(404).json({ error: 'Data withdraw tidak ditemukan' });

    const response = {
      id: withdraw._id,
      amount: withdraw.amount,
      fee: withdraw.fee,
      method: withdraw.method,
      account_number: withdraw.accountNumber,
      instant: withdraw.instant,
      status: withdraw.status,
      admin_note: withdraw.adminNote,
      created_at: withdraw.createdAt,
      completed_at: withdraw.completedAt
    };

    if (withdraw.status === 'paid' || withdraw.status === 'success') {
      response.balance_after = withdraw.balanceAfter || null;
    }

    res.json(response);
  } catch (e) {
    console.error(e);
    if (botManager) botManager.notifyError('/api/withdraw/status', e.message);
    res.status(500).json({ error: 'Gagal memeriksa status withdraw' });
  }
});

// ================== GRACEFUL SHUTDOWN ==================
process.once('SIGINT', async () => { if (botManager) await botManager.stopBot(); process.exit(0); });
process.once('SIGTERM', async () => { if (botManager) await botManager.stopBot(); process.exit(0); });

if (!ON_VERCEL) app.listen(PORT, () => console.log(`🚀 Server berjalan di http://localhost:${PORT}`));
module.exports = app;