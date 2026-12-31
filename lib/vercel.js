// Penyesuaian khusus Vercel (serverless). Tidak aktif di VPS/panel.
const crypto = require('crypto');
const ON_VERCEL = !!process.env.VERCEL;
const db = () => require('firebase-admin').firestore();
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const hookKey = () => hash('tg:' + process.env.TELEGRAM_BOT_TOKEN).slice(0, 40);

function sessionStore(session) {
  const col = () => db().collection('_sessions');
  class Store extends session.Store {
    get(id, cb) {
      col().doc(hash(id)).get().then((d) => {
        const x = d.data();
        cb(null, x && x.exp > Date.now() ? JSON.parse(x.data) : null);
      }).catch(cb);
    }
    set(id, s, cb) {
      const exp = Date.now() + (s.cookie.maxAge || 86400000);
      col().doc(hash(id)).set({ data: JSON.stringify(s), exp }).then(() => cb && cb()).catch((e) => cb && cb(e));
    }
    destroy(id, cb) {
      col().doc(hash(id)).delete().then(() => cb && cb()).catch((e) => cb && cb(e));
    }
  }
  return new Store();
}

const wdState = {
  async read() { const d = await db().collection('_state').doc('wd_manual').get(); return d.exists ? d.data().closed : null; },
  async write(closed) { await db().collection('_state').doc('wd_manual').set({ closed }); }
};

async function setWebhook(bot) {
  const base = String(process.env.SITE_URL || '').replace(/\/+$/, '');
  if (!base) return console.error('SITE_URL belum diisi, webhook bot tidak dipasang');
  const url = `${base}/tg/${hookKey()}`;
  const info = await bot.telegram.getWebhookInfo();
  if (info.url !== url) await bot.telegram.setWebhook(url);
}

function routes(app, get) {
  // Tunggu Firestore & bot siap sebelum melayani request apa pun
  app.use((req, res, next) => get().ready.then(() => next(), next));

  app.post('/tg/' + hookKey(), require('express').json(), async (req, res) => {
    const { botManager } = get();
    try { if (botManager && botManager.bot) await botManager.bot.handleUpdate(req.body); }
    catch (e) { console.error('Webhook error:', e.message); }
    res.sendStatus(200);
  });

  // Dipanggil tiap 1 menit oleh layanan cron eksternal
  app.get('/api/cron', async (req, res) => {
    if (!process.env.CRON_SECRET || req.query.key !== process.env.CRON_SECRET) return res.sendStatus(403);
    const { checkMutasi, wdTick } = get();
    await checkMutasi();
    await wdTick();
    res.json({ ok: true });
  });
}

module.exports = { ON_VERCEL, sessionStore, wdState, setWebhook, routes };
