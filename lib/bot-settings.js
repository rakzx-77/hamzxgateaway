'use strict';
/**
 * Pengaturan Admin lewat Bot Telegram.
 * Menggantikan halaman /admin/settings di website: semua konfigurasi diatur dari bot
 * (perintah /pengaturan atau tombol "Pengaturan" di /menu). Hanya Owner yang bisa.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { Telegraf } = require('telegraf');

const SECRET_KEYS = new Set([
  'gopayToken', 'gopayRefreshToken', 'orderkuotaApiKey', 'orderkuotaToken', 'pakasirApiKey',
  'xenditSecretKey', 'midtransServerKey', 'casakuLicenseKey', 'klikqrisApiKey',
  'shopeepayClientSecret', 'shopeepayPrivateKey', 'h2hPin', 'h2hPassword', 'smtpPass'
]);

// type: text | multiline | url | social | int | bool | channel | token | ownerid
const FIELDS = {
  // Umum
  name: { label: 'Nama Situs', type: 'text', required: true, group: 'umum', max: 40 },
  title: { label: 'Judul Situs', type: 'text', required: true, group: 'umum', max: 120 },
  description: { label: 'Deskripsi', type: 'text', group: 'umum', max: 500 },
  contactDeveloper: { label: 'Kontak Developer', type: 'url', group: 'umum', hint: 'Contoh: https://t.me/username' },
  channelInformation: { label: 'Channel Informasi', type: 'url', group: 'umum', hint: 'Link channel WhatsApp / Telegram' },
  // Limit & fee
  minDeposit: { label: 'Min Deposit', type: 'int', min: 0, money: true, group: 'limit' },
  minWithdraw: { label: 'Min Withdraw', type: 'int', min: 0, money: true, group: 'limit' },
  minFee: { label: 'Fee Minimum', type: 'int', min: 0, money: true, group: 'limit' },
  maxFee: { label: 'Fee Maksimum', type: 'int', min: 0, money: true, group: 'limit' },
  checkInterval: { label: 'Interval Cek Mutasi (detik)', type: 'int', min: 5, max: 3600, group: 'limit' },
  qrisExpiredMinutes: { label: 'QRIS Kedaluwarsa (menit)', type: 'int', min: 1, max: 1440, group: 'limit' },
  // Hari libur withdraw
  withdrawHolidayManualOnly: { label: 'Libur: WD Manual Saja', type: 'bool', group: 'saldo' },
  withdrawManualCloseHours: { label: 'Jam Tutup WD Manual (WIB)', type: 'hours', group: 'saldo', hint: 'Format: 12:00 - 17:00 (tutup jam 12:00, dibuka lagi jam 17:00, tiap hari WIB). Kirim - untuk menonaktifkan (WD manual selalu buka).' },
  // Sosial
  socialPopupEnabled: { label: 'Popup Sosial', type: 'bool', group: 'sosial' },
  socialWhatsappUrl: { label: 'WhatsApp', type: 'social', group: 'sosial' },
  socialYoutubeUrl: { label: 'YouTube', type: 'social', group: 'sosial' },
  socialTiktokUrl: { label: 'TikTok', type: 'social', group: 'sosial' },
  socialInstagramUrl: { label: 'Instagram', type: 'social', group: 'sosial' },
  // SMTP
  smtpUser: { label: 'SMTP User (Email)', type: 'text', group: 'smtp' },
  smtpPass: { label: 'SMTP Password', type: 'text', group: 'smtp' },
  // H2H (withdraw instan)
  h2hIdMerchant: { label: 'H2H ID Merchant', type: 'text', group: 'ins' },
  h2hPin: { label: 'H2H PIN', type: 'text', group: 'ins' },
  h2hPassword: { label: 'H2H Password', type: 'text', group: 'ins' },
  // Bot & channel
  telegramChannelId: { label: 'Channel Notifikasi', type: 'channel', group: 'tg', hint: 'Isi @username channel atau ID (-100xxxxxxxxxx). Bot harus jadi admin channel.' },
  // GoPay Merchant
  gopayDomain: { label: 'Domain', type: 'text', group: 'gw:gopaymerchant', fallback: 'gomerch.vercel.app' },
  gopayToken: { label: 'Token', type: 'text', group: 'gw:gopaymerchant' },
  gopayStaticQr: { label: 'QRIS Statis (teks payload)', type: 'multiline', group: 'gw:gopaymerchant', hint: 'Kirim teks payload QRIS (diawali 000201...). Decode gambar QR tidak tersedia di bot.' },
  gopayRefreshToken: { label: 'Refresh Token', type: 'text', group: 'gw:gopaymerchant' },
  // OrderKuota
  orderkuotaDomain: { label: 'Domain', type: 'text', group: 'gw:orderkuota' },
  orderkuotaApiKey: { label: 'API Key', type: 'text', group: 'gw:orderkuota' },
  orderkuotaUsername: { label: 'Username', type: 'text', group: 'gw:orderkuota' },
  orderkuotaToken: { label: 'Token', type: 'text', group: 'gw:orderkuota' },
  // Pakasir
  pakasirSlug: { label: 'Slug', type: 'text', group: 'gw:pakasir' },
  pakasirApiKey: { label: 'API Key', type: 'text', group: 'gw:pakasir' },
  // Xendit
  xenditSecretKey: { label: 'Secret Key', type: 'text', group: 'gw:xendit' },
  // Midtrans
  midtransServerKey: { label: 'Server Key', type: 'text', group: 'gw:midtrans' },
  midtransClientKey: { label: 'Client Key', type: 'text', group: 'gw:midtrans' },
  midtransProduction: { label: 'Mode Production', type: 'bool', group: 'gw:midtrans' },
  // Casaku
  casakuLicenseKey: { label: 'License Key', type: 'text', group: 'gw:casaku' },
  casakuQrId: { label: 'QR ID', type: 'text', group: 'gw:casaku' },
  casakuPackageIds: { label: 'Package IDs', type: 'text', group: 'gw:casaku', fallback: 'id.dana' },
  casakuPrefix: { label: 'Prefix', type: 'text', group: 'gw:casaku', fallback: 'CSK', max: 8 },
  // KlikQRIS
  klikqrisApiKey: { label: 'API Key', type: 'text', group: 'gw:klikqris' },
  klikqrisMerchantId: { label: 'Merchant ID', type: 'text', group: 'gw:klikqris' },
  klikqrisCallbackUrl: { label: 'Callback URL', type: 'text', group: 'gw:klikqris' },
  // ShopeePay
  shopeepayClientId: { label: 'Client ID', type: 'text', group: 'gw:shopeepay' },
  shopeepayClientSecret: { label: 'Client Secret', type: 'text', group: 'gw:shopeepay' },
  shopeepayMerchantId: { label: 'Merchant ID', type: 'text', group: 'gw:shopeepay' },
  shopeepayExternalStoreId: { label: 'External Store ID', type: 'text', group: 'gw:shopeepay' },
  shopeepayTerminalId: { label: 'Terminal ID', type: 'text', group: 'gw:shopeepay' },
  shopeepayPrivateKey: { label: 'Private Key', type: 'multiline', group: 'gw:shopeepay' },
  shopeepayPublicKey: { label: 'Public Key', type: 'multiline', group: 'gw:shopeepay' },
  shopeepayChannelId: { label: 'Channel ID', type: 'text', group: 'gw:shopeepay', fallback: 'WEB', max: 5 },
  shopeepayProduction: { label: 'Mode Production', type: 'bool', group: 'gw:shopeepay' }
};

const GATEWAYS = {
  gopaymerchant: { label: 'GoPay Merchant', fields: ['gopayDomain', 'gopayToken', 'gopayStaticQr', 'gopayRefreshToken'] },
  orderkuota: { label: 'OrderKuota', fields: ['orderkuotaDomain', 'orderkuotaApiKey', 'orderkuotaUsername', 'orderkuotaToken'] },
  pakasir: { label: 'Pakasir', fields: ['pakasirSlug', 'pakasirApiKey'] },
  xendit: { label: 'Xendit', fields: ['xenditSecretKey'] },
  midtrans: { label: 'Midtrans', fields: ['midtransServerKey', 'midtransClientKey', 'midtransProduction'] },
  casaku: { label: 'Casaku', fields: ['casakuLicenseKey', 'casakuQrId', 'casakuPackageIds', 'casakuPrefix'] },
  klikqris: { label: 'KlikQRIS', fields: ['klikqrisApiKey', 'klikqrisMerchantId', 'klikqrisCallbackUrl'] },
  shopeepay: { label: 'ShopeePay', fields: ['shopeepayClientId', 'shopeepayClientSecret', 'shopeepayMerchantId', 'shopeepayExternalStoreId', 'shopeepayTerminalId', 'shopeepayPrivateKey', 'shopeepayPublicKey', 'shopeepayChannelId', 'shopeepayProduction'] }
};

const GROUPS = [
  { id: 'umum', label: '🏷️ Umum', fields: ['name', 'title', 'description', 'contactDeveloper', 'channelInformation'] },
  { id: 'limit', label: '💰 Limit & Fee', fields: ['minDeposit', 'minWithdraw', 'minFee', 'maxFee', 'checkInterval', 'qrisExpiredMinutes'] },
  { id: 'gw', label: '💳 Payment Gateway' },
  { id: 'wd', label: '🏧 Withdraw Manual' },
  { id: 'ins', label: '⚡ Withdraw Instan', fields: ['h2hIdMerchant', 'h2hPin', 'h2hPassword'] },
  { id: 'saldo', label: '🏖️ Libur & Jam Tutup WD', fields: ['withdrawHolidayManualOnly', 'withdrawManualCloseHours'] },
  { id: 'sosial', label: '📣 Popup Sosial', fields: ['socialPopupEnabled', 'socialWhatsappUrl', 'socialYoutubeUrl', 'socialTiktokUrl', 'socialInstagramUrl'] },
  { id: 'smtp', label: '📧 SMTP Email', fields: ['smtpUser', 'smtpPass'] },
  { id: 'tg', label: '🤖 Bot & Channel', fields: ['telegramChannelId'] },
  { id: 'danger', label: '🗑️ Reset Database' }
];

const DAY_NAMES = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const PENDING_TTL = 10 * 60 * 1000;

module.exports = function registerBotSettings(bot, deps) {
  const {
    models, getSettings, onSaved, getOwnerId, escapeHtml: esc, parseChannelTarget, cleanSocialUrl,
    uploadsDir, restartBot, testChannel, siteName
  } = deps;
  const pending = new Map();

  // ---------- helpers ----------
  const isOwner = (c) => c.from && String(c.from.id) === String(getOwnerId());
  const rp = (n) => `Rp${Number(n || 0).toLocaleString('id-ID')}`;
  const toInt = (v) => {
    const n = parseInt(String(v).replace(/[^\d-]/g, ''), 10);
    return Number.isNaN(n) ? null : n;
  };
  const mask = (v) => {
    const s = String(v);
    return s.length <= 8 ? '••••' : `${s.slice(0, 3)}••••${s.slice(-3)}`;
  };
  const backCb = (group) => (String(group).startsWith('gw:') || String(group).startsWith('wd:') || String(group).startsWith('in:'))
    ? `st:${group}` : `st:g:${group}`;
  const plainList = (arr) => Array.from(arr || []);

  function display(key, value) {
    const def = FIELDS[key];
    if (def.type === 'bool') return value ? '✅ Aktif' : '❌ Nonaktif';
    if (value === '' || value === null || value === undefined) return def.type === 'hours' ? '<i>(tidak ada jam tutup)</i>' : '<i>(kosong)</i>';
    if (SECRET_KEYS.has(key)) return `<code>${esc(mask(value))}</code>`;
    let s = String(value).replace(/\s+/g, ' ');
    if (s.length > 40) s = `${s.slice(0, 37)}…`;
    return def.money ? `<code>${esc(rp(value))}</code>` : `<code>${esc(s)}</code>`;
  }

  function fieldButtons(s, keys) {
    const rows = [];
    let row = [];
    keys.forEach((k) => {
      const def = FIELDS[k];
      const text = def.type === 'bool' ? `${s[k] ? '✅' : '❌'} ${def.label}` : `✏️ ${def.label}`;
      row.push({ text, callback_data: def.type === 'bool' ? `st:t:${k}` : `st:e:${k}` });
      if (row.length === 2) { rows.push(row); row = []; }
    });
    if (row.length) rows.push(row);
    return rows;
  }

  function fieldLines(s, keys) {
    return keys.map((k) => `• ${esc(FIELDS[k].label)}: ${display(k, s[k])}`).join('\n');
  }

  async function show(c, view, notice) {
    const text = (notice ? `${notice}\n\n` : '') + view.text;
    const opts = { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: view.kb } };
    if (c.callbackQuery) {
      try { await c.editMessageText(text, opts); return; } catch (e) {
        if (/not modified/i.test(e.description || e.message || '')) return;
      }
    }
    await c.reply(text, opts);
  }

  // ---------- views ----------
  function viewHome(s) {
    const gw = GATEWAYS[s.paymentGateway] ? GATEWAYS[s.paymentGateway].label : s.paymentGateway;
    const kb = [];
    for (let i = 0; i < GROUPS.length; i += 2) {
      kb.push(GROUPS.slice(i, i + 2).map((g) => ({ text: g.label, callback_data: `st:g:${g.id}` })));
    }
    return {
      text: `⚙️ <b>Pengaturan ${esc(s.name || siteName || '')}</b>\n\n• Gateway aktif: <b>${esc(gw)}</b>\n• Min deposit: ${rp(s.minDeposit)} • Min WD: ${rp(s.minWithdraw)}\n\nPilih kategori yang ingin diatur:`,
      kb
    };
  }

  function viewGroup(s, id) {
    const g = GROUPS.find((x) => x.id === id);
    if (!g) return viewHome(s);
    const home = [{ text: '⬅️ Menu Pengaturan', callback_data: 'st:home' }];

    if (id === 'gw') {
      const kb = Object.keys(GATEWAYS).map((gid) => [{
        text: `${s.paymentGateway === gid ? '🟢' : '⚪'} ${GATEWAYS[gid].label}`, callback_data: `st:gw:${gid}`
      }]);
      kb.push(home);
      return { text: '💳 <b>Payment Gateway</b>\n\n🟢 = sedang aktif. Pilih gateway untuk mengatur kredensial atau mengaktifkannya.', kb };
    }

    if (id === 'wd') {
      const list = plainList(s.withdrawMethods);
      const lines = list.map((m, i) => `${i + 1}. <b>${esc(m.name)}</b> — fee ${rp(m.fee)}, min ${rp(m.min)}, max ${rp(m.max)}`).join('\n') || '<i>Belum ada metode.</i>';
      const kb = list.map((m, i) => [{ text: `✏️ ${m.name}`, callback_data: `st:wd:${i}` }]);
      kb.push([{ text: '➕ Tambah Metode', callback_data: 'st:wda' }]);
      kb.push(home);
      return { text: `🏧 <b>Metode Withdraw Manual</b>\n\n${lines}`, kb };
    }

    if (id === 'ins') {
      const list = plainList(s.instantWithdrawMethods);
      const lines = list.map((m, i) => `${i + 1}. ${m.active ? '✅' : '❌'} <b>${esc(m.name)}</b> (<code>${esc(m.code)}</code>) — fee ${rp(m.fee)}, min ${rp(m.minAmount)}, max ${rp(m.maxAmount)}`).join('\n') || '<i>Belum ada metode.</i>';
      const kb = list.map((m, i) => [{ text: `✏️ ${m.name}`, callback_data: `st:in:${i}` }]);
      kb.push([{ text: '➕ Tambah Metode Instan', callback_data: 'st:ina' }]);
      kb.push(...fieldButtons(s, g.fields));
      kb.push(home);
      return { text: `⚡ <b>Withdraw Instan</b>\n\n${lines}\n\n<b>Kredensial H2H</b>\n${fieldLines(s, g.fields)}`, kb };
    }

    if (id === 'saldo') {
      const days = new Set(plainList(s.withdrawHolidayDays).map(Number));
      const kb = fieldButtons(s, g.fields);
      kb.push(DAY_NAMES.slice(0, 4).map((n, i) => ({ text: `${days.has(i) ? '🏖️' : '▫️'} ${n}`, callback_data: `st:hd:${i}` })));
      kb.push(DAY_NAMES.slice(4).map((n, i) => ({ text: `${days.has(i + 4) ? '🏖️' : '▫️'} ${n}`, callback_data: `st:hd:${i + 4}` })));
      kb.push(home);
      const holidayText = days.size ? Array.from(days).sort().map((d) => DAY_NAMES[d]).join(', ') : 'tidak ada';
      return { text: `🏖️ <b>Libur & Jam Tutup Withdraw</b>\n\n${fieldLines(s, g.fields)}\n• Hari libur withdraw: <b>${esc(holidayText)}</b>\n\n<i>Ketuk hari (🏖️) untuk menandai/menghapus hari libur.</i>`, kb };
    }

    if (id === 'danger') {
      return {
        text: '🗑️ <b>Reset Database</b>\n\nMenghapus <b>semua user (non-admin), transaksi, API key, dan statistik</b>. Tindakan ini tidak bisa dibatalkan.',
        kb: [[{ text: '⚠️ Reset Database', callback_data: 'st:rs' }], home]
      };
    }

    const kb = fieldButtons(s, g.fields);
    let extra = '';
    if (id === 'umum') {
      kb.push([{ text: '🖼️ Ganti Logo', callback_data: 'st:logo' }]);
      extra = `\n• Logo: <code>${esc(String(s.logoUrl || '').slice(0, 60))}</code>`;
    }
    if (id === 'tg') {
      kb.push([{ text: '🔄 Restart Bot', callback_data: 'st:rb' }, { text: '📣 Tes Channel', callback_data: 'st:tc' }]);
    }
    kb.push(home);
    return { text: `<b>${esc(g.label)}</b>\n\n${fieldLines(s, g.fields)}${extra}`, kb };
  }

  function viewGateway(s, gid) {
    const gw = GATEWAYS[gid];
    if (!gw) return viewGroup(s, 'gw');
    const active = s.paymentGateway === gid;
    const kb = [];
    if (!active) kb.push([{ text: '✅ Jadikan Gateway Aktif', callback_data: `st:gwa:${gid}` }]);
    kb.push(...fieldButtons(s, gw.fields));
    kb.push([{ text: '⬅️ Daftar Gateway', callback_data: 'st:g:gw' }]);
    return {
      text: `💳 <b>${esc(gw.label)}</b> ${active ? '🟢 <i>aktif</i>' : '⚪ <i>tidak aktif</i>'}\n\n${fieldLines(s, gw.fields)}`,
      kb
    };
  }

  function viewWd(s, idx) {
    const m = plainList(s.withdrawMethods)[idx];
    if (!m) return viewGroup(s, 'wd');
    return {
      text: `🏧 <b>${esc(m.name)}</b>\n\n• Nama: <code>${esc(m.name)}</code>\n• Fee: <code>${rp(m.fee)}</code>\n• Minimal: <code>${rp(m.min)}</code>\n• Maksimal: <code>${rp(m.max)}</code>`,
      kb: [
        [{ text: '✏️ Nama', callback_data: `st:wde:${idx}:name` }, { text: '✏️ Fee', callback_data: `st:wde:${idx}:fee` }],
        [{ text: '✏️ Min', callback_data: `st:wde:${idx}:min` }, { text: '✏️ Max', callback_data: `st:wde:${idx}:max` }],
        [{ text: '🗑️ Hapus Metode', callback_data: `st:wdd:${idx}` }],
        [{ text: '⬅️ Daftar Metode', callback_data: 'st:g:wd' }]
      ]
    };
  }

  function viewIn(s, idx) {
    const m = plainList(s.instantWithdrawMethods)[idx];
    if (!m) return viewGroup(s, 'ins');
    return {
      text: `⚡ <b>${esc(m.name)}</b> ${m.active ? '✅ aktif' : '❌ nonaktif'}\n\n• Nama: <code>${esc(m.name)}</code>\n• Kode: <code>${esc(m.code)}</code>\n• Fee: <code>${rp(m.fee)}</code>\n• Minimal: <code>${rp(m.minAmount)}</code>\n• Maksimal: <code>${rp(m.maxAmount)}</code>`,
      kb: [
        [{ text: m.active ? '❌ Nonaktifkan' : '✅ Aktifkan', callback_data: `st:int:${idx}` }],
        [{ text: '✏️ Nama', callback_data: `st:ine:${idx}:name` }, { text: '✏️ Kode', callback_data: `st:ine:${idx}:code` }],
        [{ text: '✏️ Fee', callback_data: `st:ine:${idx}:fee` }, { text: '✏️ Min', callback_data: `st:ine:${idx}:minAmount` }],
        [{ text: '✏️ Max', callback_data: `st:ine:${idx}:maxAmount` }],
        [{ text: '🗑️ Hapus Metode', callback_data: `st:ind:${idx}` }],
        [{ text: '⬅️ Withdraw Instan', callback_data: 'st:g:ins' }]
      ]
    };
  }

  async function viewFor(group) {
    const s = await getSettings();
    if (!group || group === 'home') return viewHome(s);
    if (group.startsWith('gw:')) return viewGateway(s, group.slice(3));
    if (group.startsWith('wd:')) return viewWd(s, parseInt(group.slice(3), 10));
    if (group.startsWith('in:')) return viewIn(s, parseInt(group.slice(3), 10));
    return viewGroup(s, group);
  }

  // ---------- persistence ----------
  async function save(update) {
    await models.Setting.updateOne({}, update);
    const fresh = await models.Setting.findOne();
    await onSaved(fresh, Object.keys(update));
    return fresh;
  }

  // ---------- parsing & validation ----------
  async function parseField(key, raw) {
    const def = FIELDS[key];
    let text = String(raw || '').trim();
    const clear = text === '-';
    if (clear) text = '';

    if (def.type === 'int') {
      const n = toInt(text);
      if (n === null) return { error: 'Masukkan angka yang valid.' };
      if (def.min !== undefined && n < def.min) return { error: `Nilai minimal ${def.min}.` };
      if (def.max !== undefined && n > def.max) return { error: `Nilai maksimal ${def.max}.` };
      return { value: n };
    }
    if (def.type === 'hours') {
      if (!text) return { value: '' };
      const m = text.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|—|s\/d|sd|sampai|hingga|to)\s*(\d{1,2})(?:[:.](\d{2}))?$/i);
      if (!m) return { error: 'Format tidak valid. Contoh: 12:00 - 17:00' };
      const h1 = +m[1], n1 = m[2] ? +m[2] : 0, h2 = +m[3], n2 = m[4] ? +m[4] : 0;
      if (h1 > 23 || h2 > 23 || n1 > 59 || n2 > 59) return { error: 'Jam harus 00-23 dan menit 00-59.' };
      if (h1 * 60 + n1 === h2 * 60 + n2) return { error: 'Jam tutup dan jam buka tidak boleh sama.' };
      const f = (h, n) => `${String(h).padStart(2, '0')}:${String(n).padStart(2, '0')}`;
      return { value: `${f(h1, n1)} - ${f(h2, n2)}` };
    }
    if (def.type === 'social') {
      if (!text) return { value: '' };
      const url = cleanSocialUrl(text);
      return url ? { value: url } : { error: 'URL tidak valid. Contoh: https://youtube.com/@namakamu' };
    }
    if (def.type === 'url') {
      if (!text) return { value: '' };
      const url = /^https?:\/\//i.test(text) ? text : `https://${text.replace(/^\/+/, '')}`;
      return /^https?:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(url) ? { value: url } : { error: 'URL tidak valid.' };
    }
    if (def.type === 'channel') {
      if (!text) return { value: '' };
      const target = parseChannelTarget(text);
      return target ? { value: target } : { error: 'Channel tidak valid. Gunakan @username atau ID -100xxxxxxxxxx.' };
    }
    if (def.type === 'ownerid') {
      return /^\d{5,}$/.test(text) ? { value: text } : { error: 'Owner ID harus berupa angka Telegram (minimal 5 digit).' };
    }
    if (def.type === 'token') {
      if (!/^\d{6,}:[\w-]{30,}$/.test(text)) return { error: 'Format token tidak valid.' };
      try { await new Telegraf(text).telegram.getMe(); } catch (e) { return { error: 'Token ditolak Telegram: ' + (e.description || e.message) }; }
      return { value: text };
    }
    // text / multiline
    if (!text) {
      if (def.required) return { error: `${def.label} tidak boleh kosong.` };
      return { value: def.fallback || '' };
    }
    if (def.max && text.length > def.max) text = text.slice(0, def.max);
    return { value: text };
  }

  // ---------- entry points ----------
  async function openHome(c, notice) {
    pending.delete(String(c.from.id));
    await show(c, await viewFor('home'), notice);
  }

  bot.command('pengaturan', async (c) => {
    if (!isOwner(c)) return c.reply('⚠️ Hanya owner yang dapat menggunakan fitur ini.');
    await openHome(c);
  });

  bot.command('batal', async (c) => {
    if (!isOwner(c)) return undefined;
    const had = pending.delete(String(c.from.id));
    return c.reply(had ? '❎ Dibatalkan.' : 'ℹ️ Tidak ada proses yang sedang berjalan.');
  });

  function startEdit(c, key, p, backGroup, label, hint, current) {
    pending.set(String(c.from.id), { ...p, back: backGroup, ts: Date.now() });
    const text = `✏️ <b>${esc(label)}</b>\nNilai saat ini: ${current}\n${hint ? `\n<i>${esc(hint)}</i>\n` : ''}\nKirim nilai baru${p.type === 'field' ? ', atau <code>-</code> untuk mengosongkan' : ''}.\n/batal untuk membatalkan.`;
    return show(c, { text, kb: [[{ text: '✖️ Batal', callback_data: backCb(backGroup) }]] });
  }

  // ---------- callbacks ----------
  bot.action(/^st:(.+)$/, async (c) => {
    if (!isOwner(c)) return c.answerCbQuery('⚠️ Hanya owner.');
    const uid = String(c.from.id);
    const parts = c.match[1].split(':');
    const cmd = parts[0];
    try {
      await c.answerCbQuery();
      // navigasi apa pun membatalkan input yang tertunda
      pending.delete(uid);
      const s = await getSettings();

      if (cmd === 'home') return await show(c, viewHome(s));
      if (cmd === 'g') return await show(c, viewGroup(s, parts[1]));
      if (cmd === 'gw') return await show(c, viewGateway(s, parts[1]));
      if (cmd === 'wd') return await show(c, viewWd(s, parseInt(parts[1], 10)));
      if (cmd === 'in') return await show(c, viewIn(s, parseInt(parts[1], 10)));

      if (cmd === 'gwa') {
        if (!GATEWAYS[parts[1]]) return undefined;
        await save({ paymentGateway: parts[1] });
        return await show(c, await viewFor(`gw:${parts[1]}`), `✅ Gateway aktif: <b>${esc(GATEWAYS[parts[1]].label)}</b>`);
      }

      if (cmd === 'e') {
        const key = parts[1];
        const def = FIELDS[key];
        if (!def) return undefined;
        return await startEdit(c, key, { type: 'field', key }, def.group, def.label, def.hint, display(key, s[key]));
      }

      if (cmd === 't') {
        const key = parts[1];
        const def = FIELDS[key];
        if (!def || def.type !== 'bool') return undefined;
        await save({ [key]: !s[key] });
        return await show(c, await viewFor(def.group));
      }

      if (cmd === 'hd') {
        const d = parseInt(parts[1], 10);
        const set = new Set(plainList(s.withdrawHolidayDays).map(Number));
        if (set.has(d)) set.delete(d); else set.add(d);
        await save({ withdrawHolidayDays: Array.from(set).sort() });
        return await show(c, await viewFor('saldo'));
      }

      // ---- withdraw manual ----
      if (cmd === 'wda') {
        return await startEdit(c, null, { type: 'wdadd' }, 'wd', 'Tambah Metode Withdraw', 'Format: Nama|Fee|Min|Max\nContoh: OVO|1500|10000|1000000 (Min & Max opsional)', '-');
      }
      if (cmd === 'wde') {
        const idx = parseInt(parts[1], 10); const f = parts[2];
        const m = plainList(s.withdrawMethods)[idx];
        if (!m) return undefined;
        const labels = { name: 'Nama', fee: 'Fee', min: 'Minimal', max: 'Maksimal' };
        return await startEdit(c, null, { type: 'wdfield', idx, f }, `wd:${idx}`, `${m.name} — ${labels[f]}`, '', `<code>${esc(m[f])}</code>`);
      }
      if (cmd === 'wdd') {
        const idx = parseInt(parts[1], 10);
        const list = plainList(s.withdrawMethods).map((m) => ({ name: m.name, fee: m.fee, min: m.min, max: m.max }));
        if (list.length <= 1) return await c.answerCbQuery('Minimal harus ada satu metode.', { show_alert: true });
        const [removed] = list.splice(idx, 1);
        await save({ withdrawMethods: list });
        return await show(c, await viewFor('wd'), `🗑️ Metode <b>${esc(removed ? removed.name : '')}</b> dihapus.`);
      }

      // ---- withdraw instan ----
      if (cmd === 'ina') {
        return await startEdit(c, null, { type: 'inadd' }, 'ins', 'Tambah Metode Instan', 'Format: Nama|KODE|Fee|Min|Max\nContoh: OVO|BBSOVO|1500|10000|1000000', '-');
      }
      if (cmd === 'ine') {
        const idx = parseInt(parts[1], 10); const f = parts[2];
        const m = plainList(s.instantWithdrawMethods)[idx];
        if (!m) return undefined;
        const labels = { name: 'Nama', code: 'Kode', fee: 'Fee', minAmount: 'Minimal', maxAmount: 'Maksimal' };
        return await startEdit(c, null, { type: 'infield', idx, f }, `in:${idx}`, `${m.name} — ${labels[f]}`, '', `<code>${esc(m[f])}</code>`);
      }
      if (cmd === 'int') {
        const idx = parseInt(parts[1], 10);
        const list = plainList(s.instantWithdrawMethods).map((m) => ({ ...m }));
        if (!list[idx]) return undefined;
        list[idx].active = !list[idx].active;
        await save({ instantWithdrawMethods: list });
        return await show(c, await viewFor(`in:${idx}`));
      }
      if (cmd === 'ind') {
        const idx = parseInt(parts[1], 10);
        const list = plainList(s.instantWithdrawMethods).map((m) => ({ ...m }));
        const [removed] = list.splice(idx, 1);
        await save({ instantWithdrawMethods: list });
        return await show(c, await viewFor('ins'), `🗑️ Metode <b>${esc(removed ? removed.name : '')}</b> dihapus.`);
      }

      // ---- logo ----
      if (cmd === 'logo') {
        return await startEdit(c, null, { type: 'logo' }, 'umum', 'Logo Situs', 'Kirim foto/gambar (maks 2MB) atau URL gambar (https://...).', `<code>${esc(String(s.logoUrl || '').slice(0, 60))}</code>`);
      }

      // ---- sistem ----
      if (cmd === 'tc') return await testChannel(c);
      if (cmd === 'rb') {
        await c.reply('🔄 Merestart bot...');
        setTimeout(() => restartBot().catch((e) => console.error('Restart bot gagal:', e.message)), 500);
        return undefined;
      }
      if (cmd === 'rs') {
        return await startEdit(c, null, { type: 'reset' }, 'danger', 'Konfirmasi Reset Database', '⚠️ Semua user (non-admin), transaksi, API key, dan statistik akan dihapus permanen. Ketik RESET (huruf besar) untuk melanjutkan.', '-');
      }
    } catch (e) {
      console.error('Bot settings error:', e);
      try { await c.reply('❌ Terjadi kesalahan: ' + esc(e.message), { parse_mode: 'HTML' }); } catch (err) { /* ignore */ }
    }
    return undefined;
  });

  // ---------- input teks ----------
  bot.on('text', async (c, next) => {
    if (!isOwner(c)) return next();
    const uid = String(c.from.id);
    const p = pending.get(uid);
    const text = c.message.text || '';
    if (!p || text.startsWith('/')) return next();
    if (Date.now() - p.ts > PENDING_TTL) {
      pending.delete(uid);
      return c.reply('⌛ Waktu input habis. Buka lagi lewat /pengaturan.');
    }

    const fail = (msg) => c.reply(`❌ ${msg}\n\nCoba lagi, atau /batal.`);
    const done = async (notice, group) => {
      pending.delete(uid);
      await show(c, await viewFor(group || p.back), notice);
    };

    try {
      if (p.type === 'field') {
        const def = FIELDS[p.key];
        const r = await parseField(p.key, text);
        if (r.error) return await fail(r.error);
        if (SECRET_KEYS.has(p.key)) { try { await c.deleteMessage(); } catch (e) { /* ignore */ } }
        await save({ [p.key]: r.value });
        const extra = '';
        return await done(`✅ <b>${esc(def.label)}</b> diperbarui.${extra}`);
      }

      if (p.type === 'wdadd') {
        const [name, fee, min, max] = text.split('|').map((x) => x.trim());
        const feeN = toInt(fee);
        if (!name || feeN === null || feeN < 0) return await fail('Format salah. Contoh: OVO|1500|10000|1000000');
        const list = plainList((await getSettings()).withdrawMethods).map((m) => ({ name: m.name, fee: m.fee, min: m.min, max: m.max }));
        if (list.some((m) => m.name.toLowerCase() === name.toLowerCase())) return await fail('Nama metode sudah ada.');
        list.push({ name, fee: feeN, min: Math.max(0, toInt(min) || 0), max: toInt(max) > 0 ? toInt(max) : 1000000 });
        await save({ withdrawMethods: list });
        return await done(`✅ Metode <b>${esc(name)}</b> ditambahkan.`);
      }

      if (p.type === 'wdfield') {
        const list = plainList((await getSettings()).withdrawMethods).map((m) => ({ name: m.name, fee: m.fee, min: m.min, max: m.max }));
        const m = list[p.idx];
        if (!m) return await fail('Metode tidak ditemukan.');
        if (p.f === 'name') {
          if (!text.trim()) return await fail('Nama tidak boleh kosong.');
          m.name = text.trim();
        } else {
          const n = toInt(text);
          if (n === null || n < 0) return await fail('Masukkan angka yang valid.');
          m[p.f] = (p.f === 'max' && n === 0) ? 1000000 : n;
        }
        await save({ withdrawMethods: list });
        return await done('✅ Metode withdraw diperbarui.');
      }

      if (p.type === 'inadd') {
        const [name, code, fee, min, max] = text.split('|').map((x) => x.trim());
        const feeN = toInt(fee);
        if (!name || !code || feeN === null || feeN < 0) return await fail('Format salah. Contoh: OVO|BBSOVO|1500|10000|1000000');
        const list = plainList((await getSettings()).instantWithdrawMethods).map((m) => ({ ...m }));
        list.push({ name, code, fee: feeN, minAmount: toInt(min) > 0 ? toInt(min) : 10000, maxAmount: toInt(max) > 0 ? toInt(max) : 1000000, active: true });
        await save({ instantWithdrawMethods: list });
        return await done(`✅ Metode instan <b>${esc(name)}</b> ditambahkan.`);
      }

      if (p.type === 'infield') {
        const list = plainList((await getSettings()).instantWithdrawMethods).map((m) => ({ ...m }));
        const m = list[p.idx];
        if (!m) return await fail('Metode tidak ditemukan.');
        if (p.f === 'name' || p.f === 'code') {
          if (!text.trim()) return await fail('Nilai tidak boleh kosong.');
          m[p.f] = text.trim();
        } else {
          const n = toInt(text);
          if (n === null || n < 0) return await fail('Masukkan angka yang valid.');
          m[p.f] = n;
        }
        await save({ instantWithdrawMethods: list });
        return await done('✅ Metode instan diperbarui.');
      }

      if (p.type === 'logo') {
        const url = text.trim();
        if (!/^https?:\/\/[^\s"'<>]+$/i.test(url)) return await fail('Kirim foto atau URL gambar yang diawali https://');
        await replaceLogo(url);
        return await done('✅ Logo diperbarui.');
      }

      if (p.type === 'reset') {
        if (text.trim() !== 'RESET') return await fail('Konfirmasi salah. Ketik persis: RESET');
        await models.User.deleteMany({ role: 'user' });
        await models.Transaction.deleteMany({});
        if (models.ApiKey) await models.ApiKey.deleteMany({});
        await models.Stats.deleteMany({});
        await models.Stats.create({ totalDepositAmount: 0, totalDepositFee: 0, totalWithdrawAmount: 0, totalWithdrawFee: 0, totalUsers: 0, totalTransactions: 0, totalUserBalance: 0 });
        return await done('✅ Database berhasil direset.', 'home');
      }
    } catch (e) {
      console.error('Bot settings input error:', e);
      pending.delete(uid);
      return c.reply('❌ Gagal menyimpan: ' + e.message);
    }
    return undefined;
  });

  // ---------- logo dari foto ----------
  async function replaceLogo(newUrl) {
    const s = await getSettings();
    const prev = String(s.logoUrl || '');
    await save({ logoUrl: newUrl });
    if (prev.startsWith('/uploads/') && prev !== newUrl) {
      const old = path.resolve(uploadsDir, '..', '.' + prev);
      if (old.startsWith(uploadsDir + path.sep) && fs.existsSync(old)) {
        try { fs.unlinkSync(old); } catch (e) { console.error('Gagal menghapus logo lama:', e.message); }
      }
    }
  }

  async function handleLogoFile(c, fileId, mime, size) {
    if (!isOwner(c)) return false;
    const uid = String(c.from.id);
    const p = pending.get(uid);
    if (!p || p.type !== 'logo') return false;
    try {
      if (mime && !/^image\/(png|jpe?g|webp|gif)$/i.test(mime)) { await c.reply('❌ Format harus PNG/JPG/WEBP/GIF.'); return true; }
      if (size && size > 2 * 1024 * 1024) { await c.reply('❌ Ukuran file maksimal 2MB.'); return true; }
      const link = await c.telegram.getFileLink(fileId);
      const res = await axios.get(link.href || String(link), { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 2 * 1024 * 1024 });
      const ext = mime ? mime.split('/')[1].replace('jpeg', 'jpg') : 'jpg';
      const filename = `logo-${Date.now()}.${ext}`;
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, filename), Buffer.from(res.data));
      await replaceLogo(`/uploads/${filename}`);
      pending.delete(uid);
      await show(c, await viewFor('umum'), '✅ Logo diperbarui.');
    } catch (e) {
      console.error('Gagal simpan logo:', e.message);
      await c.reply('❌ Gagal menyimpan logo: ' + e.message);
    }
    return true;
  }

  bot.on('photo', async (c, next) => {
    const photos = c.message.photo || [];
    const best = photos[photos.length - 1];
    if (best && await handleLogoFile(c, best.file_id, 'image/jpeg', best.file_size)) return undefined;
    return next();
  });

  bot.on('document', async (c, next) => {
    const d = c.message.document;
    if (d && await handleLogoFile(c, d.file_id, d.mime_type, d.file_size)) return undefined;
    return next();
  });

  return { openHome };
};
