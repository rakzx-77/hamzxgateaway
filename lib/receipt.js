// Generator gambar struk HamzxPay (PAID / FAILED) untuk notifikasi deposit.
// Memakai template gambar di assets/receipt/*_blank.png lalu menulis data dinamis di atasnya.
// Butuh @napi-rs/canvas; jika belum terpasang -> return null (pesan tetap terkirim tanpa gambar).
const fs = require('fs');
const path = require('path');

let canvasLib = null;
try { canvasLib = require('@napi-rs/canvas'); } catch (e) { /* opsional */ }

const ASSETS = path.join(__dirname, '..', 'assets');
const OUT_DIR = process.env.VERCEL ? '/tmp/receipts' : path.join(__dirname, '..', 'public', 'receipts');
try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch (e) {}

// Posisi (px) pada template 1024x1536. rows = titik tengah tiap baris (user, id, nominal, fee, total, via, saldo/status, waktu)
const LAYOUT = {
  paid: {
    file: 'paid_blank.png',
    rows: [462, 525, 586, 648, 709, 770, 831, 892],
    bars: { x0: 188, x1: 835, y0: 1270, y1: 1375 },
    code: { cx: 512, base: 1417, width: 527 }
  },
  failed: {
    file: 'failed_blank.png',
    rows: [472, 533, 596, 658, 719, 780, 841, 907],
    bars: { x0: 245, x1: 790, y0: 1352, y1: 1435 },
    code: { cx: 513, base: 1468, width: 423 }
  },
  // template EXPIRED sendiri (pil status "EXPIRED" sudah ada di gambar)
  expired: {
    file: 'expired_blank.png',
    rows: [437, 501, 566, 629, 691, 754, 818, 881],
    right: 957,
    bars: { x0: 188, x1: 838, y0: 1298, y1: 1395 },
    code: { cx: 515, base: 1436, width: 514 }
  }
};
const VALUE_RIGHT = 948;   // tepi kanan nilai
const VALUE_MAX_W = 470;   // lebar maksimum nilai
const INK = '#1a1c3c';

let fontsReady = false;
const imgCache = {};

function ensureFonts() {
  if (fontsReady || !canvasLib) return;
  try {
    canvasLib.GlobalFonts.registerFromPath(path.join(ASSETS, 'fonts', 'Poppins-Medium.ttf'), 'RcptMed');
    canvasLib.GlobalFonts.registerFromPath(path.join(ASSETS, 'fonts', 'Poppins-Bold.ttf'), 'RcptBold');
  } catch (e) { console.error('Font struk gagal dimuat:', e.message); }
  fontsReady = true;
}

// pseudo-random deterministik dari teks (barcode konsisten per transaksi)
function seeded(text) {
  let h = 2166136261;
  for (const c of String(text)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1000) / 1000; };
}

function drawFitted(g, text, right, y, maxW, size) {
  let s = size;
  g.font = `${s}px RcptMed, sans-serif`;
  while (g.measureText(text).width > maxW && s > 18) { s -= 1; g.font = `${s}px RcptMed, sans-serif`; }
  g.textAlign = 'right';
  g.fillText(text, right, y);
}

// teks berjarak merata (untuk kode di bawah barcode)
function drawSpaced(g, text, cx, base, width) {
  const chars = String(text).split('');
  g.font = '30px RcptBold, monospace';
  const ws = chars.map(c => g.measureText(c).width);
  const total = ws.reduce((a, b) => a + b, 0);
  const gap = chars.length > 1 ? Math.max(0, (width - total) / (chars.length - 1)) : 0;
  let x = cx - (total + gap * (chars.length - 1)) / 2;
  g.textAlign = 'left';
  chars.forEach((c, i) => { g.fillText(c, x, base); x += ws[i] + gap; });
}

/**
 * @param {object} o {
 *   ok: boolean (true=PAID, false=FAILED), expired: boolean (FAILED + status EXPIRED), id,
 *   user, amount, fee, total, via, balance (hanya PAID), time
 * } -- semua nilai sudah berupa string siap tampil
 * @returns {Promise<string|null>} nama file png di public/receipts, atau null
 */
async function renderReceipt(o) {
  if (!canvasLib) return null;
  ensureFonts();
  const { createCanvas, loadImage } = canvasLib;
  const L = o.ok ? LAYOUT.paid : (o.expired ? LAYOUT.expired : LAYOUT.failed);

  if (!imgCache[L.file]) imgCache[L.file] = await loadImage(path.join(ASSETS, 'receipt', L.file));
  const tpl = imgCache[L.file];
  const cv = createCanvas(tpl.width, tpl.height);
  const g = cv.getContext('2d');
  g.drawImage(tpl, 0, 0);

  // nilai tiap baris
  const vals = [o.user, o.id, o.amount, o.fee, o.total, o.via, o.ok ? o.balance : null, o.time]; // baris ke-7 (STATUS) bawaan template pada FAILED/EXPIRED
  g.fillStyle = INK;
  vals.forEach((v, i) => {
    if (v == null) return; // baris STATUS pada FAILED memakai label bawaan template
    drawFitted(g, String(v), L.right || VALUE_RIGHT, L.rows[i] + 13, VALUE_MAX_W, 38);
  });

  // barcode
  const rnd = seeded(o.id);
  const b = L.bars;
  g.fillStyle = '#0d0f24';
  let x = b.x0;
  while (x < b.x1) {
    const w = 2 + Math.floor(rnd() * 5);
    if (x + w > b.x1) break;
    g.fillRect(x, b.y0, w, b.y1 - b.y0);
    x += w + 3 + Math.floor(rnd() * 4);
  }
  drawSpaced(g, String(o.id).toUpperCase(), L.code.cx, L.code.base, L.code.width);

  cleanupOld();
  const file = `${String(o.id).replace(/[^a-zA-Z0-9_-]/g, '')}-${o.ok ? 'paid' : (o.expired ? 'expired' : 'failed')}.png`;
  fs.writeFileSync(path.join(OUT_DIR, file), cv.toBuffer('image/png'));
  return file;
}

// hapus struk lama (> 3 hari), maksimal sekali per jam
let lastClean = 0;
function cleanupOld() {
  const now = Date.now();
  if (now - lastClean < 3600 * 1000) return;
  lastClean = now;
  try {
    for (const f of fs.readdirSync(OUT_DIR)) {
      const p = path.join(OUT_DIR, f);
      if (now - fs.statSync(p).mtimeMs > 3 * 24 * 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (e) {}
}

module.exports = { renderReceipt };
