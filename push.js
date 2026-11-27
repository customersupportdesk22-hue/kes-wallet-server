// Targeted Web Push (per customer) + one-time "open in app" login links.
// npm i web-push      Generate keys once:  npx web-push generate-vapid-keys
// Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:info@biasharaloans.co.ke), SITE_URL
const crypto = require('crypto');
let webpush = null;
try { webpush = require('web-push'); } catch (_) { console.warn('web-push not installed: run npm i web-push'); }

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function setupPush({ app, db, auth, jwt, JWT_SECRET, sanitize, getUserById }) {
  const Subs = db.collection('push_subscriptions');
  const Magic = db.collection('magic_links');
  const SITE_URL = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || 'https://biasharaloans.co.ke').replace(/\/$/, '');
  const enabled = !!(webpush && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  if (enabled) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:info@biasharaloans.co.ke', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  else console.warn('⚠️ Web push disabled: set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY and install web-push');

  Subs.createIndex({ endpoint: 1 }, { unique: true }).catch(() => {});
  Subs.createIndex({ user_id: 1 }).catch(() => {});
  Magic.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
  Magic.createIndex({ token_hash: 1 }, { unique: true }).catch(() => {});

  // One-time login link: valid 15 min, usable once. Turn off with MAGIC_LINK=off.
  async function makeMagicToken(userId) {
    if (process.env.MAGIC_LINK === 'off') return null;
    const token = crypto.randomBytes(24).toString('base64url');
    await Magic.insertOne({ token_hash: sha(token), user_id: String(userId), used: false, expires_at: new Date(Date.now() + 15 * 60 * 1000) });
    return token;
  }

  /** Send a push to every device a customer has registered. Never throws. */
  async function pushToUser(userId, { title, body, nid, url, tag }) {
    if (!enabled) return 0;
    try {
      const subs = await Subs.find({ user_id: String(userId) }).toArray();
      if (!subs.length) return 0;
      const ml = await makeMagicToken(userId);
      const target = new URL(url || SITE_URL + '/');
      if (nid) target.searchParams.set('n', String(nid));
      if (ml) target.searchParams.set('ml', ml);
      const payload = JSON.stringify({ title, body: String(body || '').slice(0, 180), url: target.toString(), tag: tag || ('n-' + (nid || Date.now())) });
      let ok = 0;
      await Promise.all(subs.map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 60 * 60 * 24, urgency: 'high' });
          ok++;
        } catch (e) {
          if (e && (e.statusCode === 404 || e.statusCode === 410)) await Subs.deleteOne({ endpoint: s.endpoint }).catch(() => {});
          else console.error('push failed:', e && e.statusCode, e && e.body && String(e.body).slice(0, 80));
        }
      }));
      return ok;
    } catch (e) { console.error('pushToUser error:', e.message); return 0; }
  }

  /** Push for many notification docs (broadcast). Sends in small batches so a big list does not stall the server. */
  async function pushToMany(docs) {
    if (!enabled) return;
    for (let i = 0; i < docs.length; i += 25) {
      await Promise.all(docs.slice(i, i + 25).map((d) => pushToUser(d.user_id, { title: d.title, body: d.message, nid: d._id && String(d._id) })));
    }
  }

  app.get('/api/push/key', (req, res) => res.json({ enabled, key: enabled ? process.env.VAPID_PUBLIC_KEY : null }));

  app.post('/api/push/subscribe', auth, async (req, res) => {
    try {
      const s = req.body && req.body.subscription;
      if (!s || !s.endpoint || !s.keys || !s.keys.p256dh || !s.keys.auth) return res.status(400).json({ error: 'Invalid subscription' });
      await Subs.updateOne({ endpoint: s.endpoint }, {
        $set: { user_id: String(req.userId), keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, ua: String(req.headers['user-agent'] || '').slice(0, 200), updated_at: new Date() },
        $setOnInsert: { created_at: new Date() }
      }, { upsert: true });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Failed to save subscription' }); }
  });

  app.post('/api/push/unsubscribe', auth, async (req, res) => {
    try { await Subs.deleteOne({ endpoint: String(req.body.endpoint || ''), user_id: String(req.userId) }); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  app.post('/api/push/test', auth, async (req, res) => {
    const sent = await pushToUser(req.userId, { title: '🔔 Test notification', body: 'Push notifications are working on this device.' });
    res.json({ ok: true, sent });
  });

  // Exchange a one-time link token for a normal login token (used when the customer taps a notification).
  app.post('/api/auth/magic', async (req, res) => {
    try {
      const token = String(req.body.token || '');
      if (token.length < 20 || token.length > 100) return res.status(400).json({ error: 'Invalid link' });
      const doc = await Magic.findOneAndUpdate(
        { token_hash: sha(token), used: false, expires_at: { $gt: new Date() } },
        { $set: { used: true, used_at: new Date() } }
      );
      const row = doc && (doc.value !== undefined ? doc.value : doc);   // driver v5 returns {value}, v6 returns the doc
      if (!row || !row.user_id) return res.status(410).json({ error: 'This link has expired. Please log in.' });
      const user = await getUserById(row.user_id);
      if (!user || user.status === 'suspended') return res.status(403).json({ error: 'Account unavailable' });
      const jwtToken = jwt.sign({ userId: user._id.toString() }, JWT_SECRET, { expiresIn: '90d' });
      res.json({ token: jwtToken, user: sanitize(user) });
    } catch (e) { res.status(500).json({ error: 'Login failed' }); }
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * Send a broadcast: push to every customer who has the app/notifications on, and (optionally) SMS the rest.
   * Returns counts immediately; sending continues in the background.
   *   docs: notification docs [{user_id,title,message,_id}]   phoneById: Map(user_id -> phone)
   */
  async function deliver(docs, phoneById, { sms = false, sendSMS = null } = {}) {
    const ids = docs.map((d) => d.user_id);
    const have = enabled ? new Set(await Subs.distinct('user_id', { user_id: { $in: ids } })) : new Set();
    const withPush = docs.filter((d) => have.has(d.user_id));
    const noPush = docs.filter((d) => !have.has(d.user_id));
    const smsList = sms && sendSMS ? noPush.filter((d) => phoneById.get(d.user_id)) : [];
    (async () => {
      await pushToMany(withPush);
      for (const d of smsList) {                       // one SMS at a time so the SMS gateway is not flooded
        await Promise.resolve(sendSMS(phoneById.get(d.user_id), (d.title + ': ' + d.message).slice(0, 320))).catch(() => {});
        await sleep(300);
      }
    })().catch((e) => console.error('broadcast delivery error:', e.message));
    return { push_customers: withPush.length, no_push_customers: noPush.length, sms_queued: smsList.length };
  }

  return { pushToUser, pushToMany, deliver, enabled };
}

module.exports = { setupPush };
