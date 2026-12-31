// ═══════════════════════════════════════════════════════════════════════
// RICH LAYER - membuat SELURUH pesan bot (Telegraf) menjadi Rich Message
// (Bot API 10.x): tombol inline ikut tampil DI DALAM pesan sebagai rich button.
//
// Cara kerja: method instance `bot.telegram` ditimpa, jadi semua yang lewat
//   ctx.reply / ctx.replyWithMarkdown / ctx.editMessageText /
//   ctx.editMessageReplyMarkup / telegram.sendMessage / telegram.editMessageText
// otomatis dikirim sebagai sendRichMessage / editMessageText(rich_message).
// Kode lama TIDAK perlu diubah. Kalau Telegram menolak, otomatis fallback ke
// pesan biasa. Matikan: env AUTO_RICH=0, atau per pesan { noRich: true }.
//
// Aturan teks:
//   parse_mode HTML      -> dipakai apa adanya
//   parse_mode Markdown  -> dikonversi ke HTML
//   tanpa parse_mode     -> di-escape (aman untuk teks seperti "<teks pesan>")
// ═══════════════════════════════════════════════════════════════════════

const STORE_MAX = 800;
const store = new Map(); // "chatId:messageId" -> { html, markup }

function remember(chatId, messageId, entry) {
  if (chatId == null || messageId == null) return;
  const key = `${chatId}:${messageId}`;
  store.delete(key);
  store.set(key, entry);
  if (store.size > STORE_MAX) store.delete(store.keys().next().value);
}

function recall(chatId, messageId) {
  return store.get(`${chatId}:${messageId}`) || null;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

// Markdown (Telegram legacy) -> HTML
function markdownToHtml(input) {
  const keep = [];
  let t = String(input ?? '');
  t = t.replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|tg-spoiler|blockquote)(?:\s[^>]*)?>/gi, (m) => {
    keep.push(m);
    return `\u0000${keep.length - 1}\u0000`;
  });
  t = escapeHtml(t);
  t = t.replace(/```([\s\S]*?)```/g, (_, c) => `<pre>${c}</pre>`);
  t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  t = t.replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, '$1<b>$2</b>');
  t = t.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>');
  t = t.replace(/\\([_*~`[\]()])/g, '$1');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
}

// Enter di HTML rich = spasi biasa -> ganti <br> (kecuali di dalam <pre>)
function toRichHtml(html) {
  return String(html ?? '')
    .split(/(<pre[\s\S]*?<\/pre>)/gi)
    .map((part, i) => (i % 2 ? part : part.replace(/\r?\n/g, '<br>')))
    .join('');
}

function buttonStyle(style, hasUrl) {
  const s = String(style || '').toLowerCase();
  if (s === 'danger' || s === 'success' || s === 'primary') return s;
  if (s === 'link') return 'link';
  return hasUrl ? 'link' : 'primary';
}

function buttonToHtml(btn) {
  if (!btn || typeof btn !== 'object') return '';
  const text = escapeHtml(btn.text || 'Button');
  let attrs = ` style="${buttonStyle(btn.style, btn.url != null)}"`;
  if (btn.callback_data != null) attrs += ` type="callback_data" data="${escapeAttr(btn.callback_data)}"`;
  else if (btn.url != null) attrs += ` type="url" url="${escapeAttr(btn.url)}"`;
  else if (btn.web_app && btn.web_app.url) attrs += ` type="web_app" url="${escapeAttr(btn.web_app.url)}"`;
  else if (btn.copy_text && btn.copy_text.text != null) attrs += ` type="copy_text" text="${escapeAttr(btn.copy_text.text)}"`;
  else if (btn.switch_inline_query != null) attrs += ` type="switch_inline_query" query="${escapeAttr(btn.switch_inline_query)}"`;
  else attrs += ' type="disabled"';
  return `<tg-button${attrs}>${text}</tg-button>`;
}

function keyboardToHtml(markup) {
  const rows = markup && Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [];
  return rows
    .map((row) => {
      const b = (Array.isArray(row) ? row : []).map(buttonToHtml).filter(Boolean).join('');
      return b ? `<tg-button-row>${b}</tg-button-row>` : '';
    })
    .filter(Boolean)
    .join('');
}

function buttonToBlock(btn) {
  if (!btn || typeof btn !== 'object') return null;
  const out = { text: String(btn.text || 'Button'), style: buttonStyle(btn.style, btn.url != null) };
  if (btn.callback_data != null) out.callback_data = String(btn.callback_data);
  else if (btn.url != null) out.url = String(btn.url);
  else if (btn.web_app) out.web_app = btn.web_app;
  else if (btn.copy_text) out.copy_text = btn.copy_text;
  else if (btn.switch_inline_query != null) out.switch_inline_query = String(btn.switch_inline_query);
  else out.disabled = {};
  return out;
}

function keyboardToBlocks(markup) {
  const rows = markup && Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [];
  return rows
    .map((row) => {
      const buttons = (Array.isArray(row) ? row : []).map(buttonToBlock).filter(Boolean);
      return buttons.length ? { type: 'buttons', buttons } : null;
    })
    .filter(Boolean);
}

// ───────────────────────────────────────────────────────────────────────
// HTML -> RICH BLOCKS (tampilan penuh: header brand, judul, tabel, divider,
// tombol, footer). Dipakai otomatis untuk SEMUA pesan bot, jadi tidak perlu
// mengubah tiap pemanggil. Pola yang dikenali per baris:
//   🌐 <b>Nama | Payment Gateway</b>   -> tabel header brand
//   🏧 <b>JUDUL</b>                    -> heading
//   🆔 <b>Label</b>: nilai             -> baris tabel (label | nilai)
//   • Label: nilai / Label: nilai      -> baris tabel
//   <i>⏰ waktu</i>                    -> footer (brand • waktu)
//   lainnya                            -> paragraf
// ───────────────────────────────────────────────────────────────────────
function unescapeHtml(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// HTML inline -> array node rich (string / {type:'bold'} / {type:'code'})
function inlineNodes(html) {
  const parts = String(html ?? '').split(/(<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>)/i);
  const out = [];
  let bold = false;
  let code = false;
  const push = (node) => {
    if (typeof node === 'string' && typeof out[out.length - 1] === 'string') out[out.length - 1] += node;
    else out.push(node);
  };
  for (const part of parts) {
    if (!part) continue;
    const tag = part.match(/^<(\/?)([a-z][a-z0-9-]*)/i);
    if (tag && part[0] === '<') {
      const closing = !!tag[1];
      const name = tag[2].toLowerCase();
      if (name === 'b' || name === 'strong') bold = !closing;
      else if (name === 'code' || name === 'pre') code = !closing;
      continue;
    }
    const text = unescapeHtml(part);
    if (!text) continue;
    if (code) push({ type: 'code', text });
    else if (bold) push({ type: 'bold', text });
    else push(text);
  }
  if (!out.length) return '';
  return out.length === 1 && typeof out[0] === 'string' ? out[0] : out;
}

function plainText(html) {
  return unescapeHtml(String(html ?? '').replace(/<[^>]+>/g, ''));
}

const cell = (text) => ({ align: 'left', valign: 'middle', text });

function htmlToBlocks(html, options = {}) {
  const brand = options.brand ? String(options.brand) : '';
  const src = String(html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/?pre>/gi, (m) => (m[1] === '/' ? '</code>' : '<code>'));
  const blocks = [];
  let rows = [];
  let footerTime = null;
  let hasBrand = false;
  const flush = () => {
    if (rows.length) blocks.push({ type: 'table', is_bordered: true, is_striped: true, cells: rows });
    rows = [];
  };

  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }

    let m = line.match(/^🌐\s*<b>(.+)<\/b>$/);
    if (m && !hasBrand) {
      flush();
      hasBrand = true;
      blocks.push({ type: 'table', is_bordered: true, cells: [[{ align: 'center', valign: 'middle', text: [{ type: 'bold', text: plainText(m[1]) }] }]] });
      continue;
    }

    m = line.match(/^<i>\s*⏰\s*(.+?)\s*<\/i>$/);
    if (m) { footerTime = plainText(m[1]); continue; }

    m = line.match(/^(?:(\S{1,8})\s+)?<b>([^<]+)<\/b>$/);
    if (m && !/:\s*$/.test(m[2])) {
      flush();
      blocks.push({ type: 'heading', size: 2, text: `${m[1] ? m[1] + ' ' : ''}${unescapeHtml(m[2])}`.trim() });
      continue;
    }

    m = line.match(/^([^<\s]{0,8}\s?)<b>([^<]+)<\/b>\s*:\s*(.*)$/);
    if (m) { rows.push([cell(`${m[1]}${unescapeHtml(m[2])}`.trim()), cell(inlineNodes(m[3]) || '-')]); continue; }

    m = line.match(/^<i>\s*[-•]\s*([^<]+?):\s*<\/i>\s*(.*)$/);
    if (m) { rows.push([cell(unescapeHtml(m[1])), cell(inlineNodes(m[2]) || '-')]); continue; }

    m = line.match(/^[•\-–]\s*([^:<]{1,40}):\s*(.+)$/);
    if (m) { rows.push([cell(unescapeHtml(m[1])), cell(inlineNodes(m[2]))]); continue; }

    m = line.match(/^([^<:\n]{1,30}):\s+(.+)$/);
    if (m && !/^https?$/i.test(m[1])) { rows.push([cell(unescapeHtml(m[1]).trim()), cell(inlineNodes(m[2]))]); continue; }

    flush();
    blocks.push({ type: 'paragraph', text: inlineNodes(line) });
  }
  flush();

  const footer = footerTime ? `${brand ? brand + ' • ' : ''}${footerTime}` : brand;
  if (blocks.length && footer) {
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'footer', text: footer });
  }
  return blocks;
}

function hasInlineKb(extra) {
  const m = extra && extra.reply_markup;
  return !!(m && Array.isArray(m.inline_keyboard) && m.inline_keyboard.some((r) => Array.isArray(r) && r.length));
}

// extra untuk pesan rich: buang parse_mode / noRich / keyboard inline (sudah masuk ke dalam pesan)
function richExtra(extra) {
  const out = { ...(extra || {}) };
  delete out.parse_mode;
  delete out.parseMode;
  delete out.noRich;
  delete out.entities;
  delete out.link_preview_options;
  delete out.disable_web_page_preview;
  if (out.reply_markup && Array.isArray(out.reply_markup.inline_keyboard)) delete out.reply_markup;
  return out;
}

function classicExtra(extra) {
  if (!extra || typeof extra !== 'object' || !('noRich' in extra)) return extra;
  const { noRich, ...rest } = extra;
  return rest;
}

function textToHtml(text, extra) {
  const mode = String((extra && (extra.parse_mode || extra.parseMode)) || '').toLowerCase();
  if (mode === 'html') return String(text);
  if (mode === 'markdown' || mode === 'markdownv2') return markdownToHtml(text);
  return escapeHtml(text);
}

function isFallbackError(err) {
  const msg = String((err && (err.description || err.message)) || '');
  if (/not modified|message to edit not found|flood|too many requests|blocked|forbidden|chat not found/i.test(msg)) return false;
  return /parse|rich|entit|invalid|unsupported|not supported|bad request|can't|cannot|unknown|not found|method/i.test(msg);
}

function install(telegram, options = {}) {
  const log = options.log || ((...a) => console.error(...a));
  const orig = {
    sendMessage: telegram.sendMessage.bind(telegram),
    editMessageText: telegram.editMessageText.bind(telegram),
    editMessageReplyMarkup: telegram.editMessageReplyMarkup.bind(telegram),
  };
  let disabledUntil = 0;

  const enabled = () => process.env.AUTO_RICH !== '0' && Date.now() >= disabledUntil;

  // Method rich tidak dikenal server -> jangan coba lagi selama 10 menit
  function noteFailure(err) {
    const msg = String((err && (err.description || err.message)) || '');
    if (/method not found|unknown method|404/i.test(msg)) {
      disabledUntil = Date.now() + 10 * 60 * 1000;
      log('⚠️ Rich Message tidak didukung server Telegram, pakai pesan biasa (10 menit):', msg);
    }
  }

  const brandName = () => {
    try { return String((typeof options.brand === 'function' ? options.brand() : options.brand) || ''); } catch (e) { return ''; }
  };

  // Susun rich_message: blocks (tampilan penuh) dulu; kalau gagal -> html rich biasa
  function bodies(html, extra) {
    const list = [];
    if (process.env.RICH_BLOCKS !== '0') {
      const blocks = htmlToBlocks(html, { brand: brandName() });
      if (blocks.length) list.push({ blocks: [...blocks, ...keyboardToBlocks(extra && extra.reply_markup)] });
    }
    list.push({ html: toRichHtml(html) + keyboardToHtml(extra && extra.reply_markup), skip_entity_detection: true });
    return list;
  }

  async function tryBodies(method, base, html, extra) {
    let lastErr;
    for (const rich_message of bodies(html, extra)) {
      try {
        return await telegram.callApi(method, { ...base, rich_message, ...richExtra(extra) });
      } catch (err) {
        lastErr = err;
        if (!isFallbackError(err)) throw err;
        log('⚠️ Rich blocks gagal, coba format berikutnya:', err.message);
      }
    }
    throw lastErr;
  }

  async function sendRichHtml(chatId, html, extra) {
    const res = await tryBodies('sendRichMessage', { chat_id: chatId }, html, extra);
    if (res && res.message_id != null) remember(chatId, res.message_id, { html, markup: extra && extra.reply_markup });
    return res;
  }

  async function editRichHtml(target, html, extra) {
    const res = await tryBodies('editMessageText', target, html, extra);
    if (target.chat_id != null && target.message_id != null) {
      remember(target.chat_id, target.message_id, { html, markup: extra && extra.reply_markup });
    }
    return res;
  }

  telegram.sendMessage = async function (chatId, text, extra) {
    if (!enabled() || typeof text !== 'string' || !text.trim() || (extra && extra.noRich)) {
      return orig.sendMessage(chatId, text, classicExtra(extra));
    }
    try {
      return await sendRichHtml(chatId, textToHtml(text, extra), extra);
    } catch (err) {
      noteFailure(err);
      if (!isFallbackError(err)) throw err;
      log('⚠️ Rich gagal, kirim pesan biasa:', err.message);
      return orig.sendMessage(chatId, text, classicExtra(extra));
    }
  };

  telegram.editMessageText = async function (chatId, messageId, inlineMessageId, text, extra) {
    if (!enabled() || typeof text !== 'string' || !text.trim() || (extra && extra.noRich)) {
      return orig.editMessageText(chatId, messageId, inlineMessageId, text, classicExtra(extra));
    }
    const target = inlineMessageId ? { inline_message_id: inlineMessageId } : { chat_id: chatId, message_id: messageId };
    try {
      return await editRichHtml(target, textToHtml(text, extra), extra);
    } catch (err) {
      noteFailure(err);
      if (!isFallbackError(err)) throw err;
      log('⚠️ Edit rich gagal, edit pesan biasa:', err.message);
      return orig.editMessageText(chatId, messageId, inlineMessageId, text, classicExtra(extra));
    }
  };

  // Tombol ada DI DALAM rich message, jadi mengganti keyboard = edit ulang pesannya
  telegram.editMessageReplyMarkup = async function (chatId, messageId, inlineMessageId, markup) {
    const saved = !inlineMessageId && enabled() ? recall(chatId, messageId) : null;
    if (saved) {
      try {
        return await editRichHtml({ chat_id: chatId, message_id: messageId }, saved.html, { reply_markup: markup });
      } catch (err) {
        noteFailure(err);
        if (!isFallbackError(err)) throw err;
      }
    }
    return orig.editMessageReplyMarkup(chatId, messageId, inlineMessageId, markup);
  };

  // Kirim rich message berbasis blocks (photo, heading, table, buttons, footer, dst)
  async function sendRichBlocks(chatId, blocks, extra) {
    const all = hasInlineKb(extra) ? [...blocks, ...keyboardToBlocks(extra.reply_markup)] : blocks;
    return telegram.callApi('sendRichMessage', {
      chat_id: chatId,
      rich_message: { blocks: all },
      ...richExtra(extra),
    });
  }

  return { sendRichBlocks, recall, escapeHtml, enabled };
}

module.exports = {
  install,
  recall,
  escapeHtml,
  markdownToHtml,
  htmlToBlocks,
  inlineNodes,
  toRichHtml,
  keyboardToHtml,
  keyboardToBlocks,
  textToHtml,
  isFallbackError,
};
