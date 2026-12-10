// Automatic daily customer notifications, written by AI in a professional tone.
//
//  * Runs once a day (default 09:00 Nairobi time) and sends ONE notification to each customer.
//  * Three audiences so the message is useful:  KYC not done  ->  wallet not activated  ->  everyone else.
//  * AI writes one message per audience (not one per customer), so cost stays tiny.
//  * If AI is not configured, or its answer fails the safety checks, a built-in professional message is used.
//  * Admin can turn it on/off, change the hour, preview and "send now" from the admin Notifications tab.
const fs = require('fs');
const path = require('path');
const { aiGenerate, aiConfigured } = require('./ai');

const SETTINGS_KEY = 'daily_ai_notifications';
const EAT_OFFSET_MS = 3 * 3600 * 1000; // Kenya = UTC+3, no daylight saving

let KB = '';
try { KB = fs.readFileSync(path.join(__dirname, 'ai-kb.txt'), 'utf8').trim(); } catch (_) {}

// One theme per weekday so customers do not receive the same idea every day.
const THEMES = [
  'Sunday: a calm reminder to plan the week ahead and keep records of business income and expenses',
  'Monday: a motivating start to the week for business owners',
  'Tuesday: a security reminder - never share your PIN, password or SMS codes with anyone, including staff',
  'Wednesday: a tip on responsible borrowing - borrow only what the business can comfortably repay',
  'Thursday: a reminder that repaying on time builds a strong record with Biashara Boost Loans',
  'Friday: encourage customers to review their account, wallet and notifications before the weekend',
  'Saturday: a thank-you message to customers and a reminder that support is available on live chat'
];

// Built-in messages used when AI is off or its reply is rejected. {name} becomes the customer's first name.
const FALLBACK = {
  kyc: [
    ['Complete your verification', 'Hello {name}, complete your identity verification (KYC) in the app so your loan application can be reviewed without delay.'],
    ['Verification reminder', 'Hello {name}, your KYC is not complete yet. Upload your ID photos and a selfie in the app to continue.']
  ],
  wallet: [
    ['Activate your wallet', 'Hello {name}, activate your wallet in the app to start using Biashara Boost Loans services.'],
    ['Your wallet is waiting', 'Hello {name}, your account is ready. Activate your wallet in the app to continue.']
  ],
  general: [
    ['Good morning from Biashara Boost', 'Hello {name}, we wish you a productive day. Open the app any time to check your account and notifications.'],
    ['Keep your account secure', 'Hello {name}, never share your PIN, password or SMS codes with anyone, including our staff.'],
    ['We are here to help', 'Hello {name}, have a question? Our support team is available on live chat inside the app.'],
    ['Grow your business, achieve more', 'Hello {name}, keep records of your income and expenses. Good records help your business grow.']
  ]
};

const AUDIENCE_GOAL = {
  kyc: 'The customer has NOT completed identity verification (KYC). Politely remind them to upload the front and back of their Kenyan National ID and a selfie in the app.',
  wallet: 'The customer has completed registration but has NOT activated their wallet. Politely invite them to activate it in the app.',
  general: 'The customer is fully set up. Send a short, useful, friendly daily message based on the theme.'
};

function eatNow(d = new Date()) {
  const e = new Date(d.getTime() + EAT_OFFSET_MS);
  return { dateKey: e.toISOString().slice(0, 10), hour: e.getUTCHours(), weekday: e.getUTCDay(), dayOfYear: Math.floor((e - Date.UTC(e.getUTCFullYear(), 0, 0)) / 86400000) };
}

// Safety checks on AI text: short, no links, no promises, no numbers/rates that were not given to it.
function cleanAiNotice(raw) {
  let obj;
  try { obj = JSON.parse(String(raw).replace(/```json|```/g, '').trim()); } catch (_) { return null; }
  const title = String(obj && obj.title || '').replace(/\s+/g, ' ').trim();
  const message = String(obj && obj.message || '').replace(/\s+/g, ' ').trim();
  if (title.length < 4 || title.length > 70 || message.length < 20 || message.length > 320) return null;
  const all = (title + ' ' + message).toLowerCase();
  if (/(https?:|www\.|\.com|\.co\.ke)/.test(all)) return null;
  if (/\d+\s?%|interest rate|guarantee|guaranteed|instant(ly)? approv|pre-?approved|you (have )?won|free money/.test(all)) return null;
  if (/\b\d{6,}\b/.test(all)) return null;
  if (!/\{name\}/i.test(message)) return null;
  return { title, message };
}

async function writeNotice(audience, recentTitles, { themeText }) {
  const fb = () => {
    const list = FALLBACK[audience];
    const pick = list[(eatNow().dayOfYear) % list.length];
    return { title: pick[0], message: pick[1], source: 'template' };
  };
  if (!aiConfigured()) return fb();
  try {
    const system = [
      'You write the daily in-app notification for Biashara Boost Loans, a Kenyan digital lender.',
      'Tone: professional, warm, respectful and clear. Plain English. No slang. At most ONE emoji, and only if it fits.',
      'Hard rules: do not mention interest rates, fees, amounts, percentages, approval promises or guarantees. Do not include links or phone numbers. Do not pressure or scare the customer. Never ask for a PIN, password or code.',
      'The message must start with a greeting that uses the placeholder {name} exactly once, e.g. "Hello {name}, ...".',
      'Title: 3-8 words. Message: 1-2 sentences, under 260 characters.',
      'Reply with JSON only: {"title":"...","message":"..."}',
      KB ? ('Company facts you may rely on:\n' + KB.slice(0, 3500)) : ''
    ].filter(Boolean).join('\n');
    const user = [
      'Audience: ' + AUDIENCE_GOAL[audience],
      'Theme for today: ' + themeText,
      recentTitles.length ? ('Do NOT repeat these recent titles: ' + recentTitles.join(' | ')) : ''
    ].filter(Boolean).join('\n');
    const raw = await aiGenerate({ system, messages: [{ role: 'user', content: user }], json: true, maxTokens: 300, timeoutMs: 20000 });
    const ok = cleanAiNotice(raw);
    if (ok) return { ...ok, source: 'ai' };
    console.warn('[daily-notify] AI text rejected by safety checks, using template for', audience);
  } catch (e) {
    console.warn('[daily-notify] AI failed:', e && e.message);
  }
  return fb();
}

function setupDailyNotify({ app, auth, getUserById, users, notifications, settings, db, ObjectId, sendSMS, getPushApi, getChatIo }) {
  const Subs = db.collection('push_subscriptions');
  notifications.createIndex({ type: 1, day: 1, user_id: 1 }).catch(() => {});

  async function getConfig() {
    const d = (await settings.findOne({ key: SETTINGS_KEY })) || {};
    const hour = Number.isInteger(d.send_hour) ? Math.min(20, Math.max(7, d.send_hour)) : 9;
    return { enabled: d.enabled !== false, send_hour: hour, sms_fallback: d.sms_fallback === true, last_run_date: d.last_run_date || null, last_result: d.last_result || null };
  }

  async function buildNotices() {
    const t = eatNow();
    const themeText = THEMES[t.weekday];
    const recent = await notifications.find({ type: 'auto_daily' }, { projection: { title: 1 } }).sort({ created_at: -1 }).limit(60).toArray();
    const recentTitles = [...new Set(recent.map((r) => r.title))].slice(0, 6);
    const out = {};
    for (const a of ['kyc', 'wallet', 'general']) out[a] = await writeNotice(a, recentTitles, { themeText });
    return out;
  }

  const firstName = (u) => String(u.name || 'Customer').trim().split(/\s+/)[0] || 'Customer';

  async function runOnce({ source = 'schedule' } = {}) {
    const t = eatNow();
    const notices = await buildNotices();
    const customers = await users.find({ role: { $ne: 'admin' }, status: { $ne: 'suspended' } }, { projection: { _id: 1, name: 1, phone: 1, kyc_status: 1, wallet_activated: 1 } }).toArray();
    if (!customers.length) return { sent: 0, reason: 'no customers' };
    const ids = customers.map((c) => c._id.toString());
    const already = new Set((await notifications.find({ type: 'auto_daily', day: t.dateKey, user_id: { $in: ids } }, { projection: { user_id: 1 } }).toArray()).map((x) => x.user_id));
    const createdAt = new Date();
    const docs = [];
    const counts = { kyc: 0, wallet: 0, general: 0 };
    for (const c of customers) {
      const id = c._id.toString();
      if (already.has(id)) continue;
      const audience = (c.kyc_status || 'unverified') !== 'verified' ? 'kyc' : (c.wallet_activated ? 'general' : 'wallet');
      const n = notices[audience];
      counts[audience]++;
      docs.push({
        user_id: id, title: n.title.replace(/\{name\}/gi, firstName(c)), message: n.message.replace(/\{name\}/gi, firstName(c)),
        read: false, created_at: createdAt, sent_by: 'system', type: 'auto_daily', category: audience, target: 'all_customers', day: t.dateKey
      });
    }
    if (!docs.length) return { sent: 0, reason: 'already sent today' };
    await notifications.insertMany(docs);
    const chatIo = getChatIo && getChatIo();
    if (chatIo) docs.forEach((d) => { try { chatIo.notifyUser(d.user_id, { title: d.title }); } catch (_) {} });
    const pushApi = getPushApi && getPushApi();
    const phoneById = new Map(customers.map((c) => [c._id.toString(), c.phone]));
    const cfg = await getConfig();
    // Phone push reaches everyone who allowed notifications (works with the screen off). SMS fallback (optional) covers the rest.
    const delivery = pushApi ? await pushApi.deliver(docs, phoneById, { sms: cfg.sms_fallback === true, sendSMS }) : {};
    console.log(`[daily-notify] ${source}: sent ${docs.length} (kyc ${counts.kyc}, wallet ${counts.wallet}, general ${counts.general})`);
    return { sent: docs.length, counts, sources: { kyc: notices.kyc.source, wallet: notices.wallet.source, general: notices.general.source }, ...delivery };
  }

  // Scheduler: checks every 5 minutes. The date is claimed atomically so it can never send twice in a day.
  async function tick() {
    try {
      const cfg = await getConfig();
      const t = eatNow();
      if (!cfg.enabled || t.hour < cfg.send_hour || t.hour > 21 || cfg.last_run_date === t.dateKey) return;
      const claim = await settings.updateOne(
        { key: SETTINGS_KEY, last_run_date: { $ne: t.dateKey } },
        { $set: { last_run_date: t.dateKey, last_run_at: new Date() }, $setOnInsert: { enabled: true } },
        { upsert: false }
      );
      let claimed = claim.modifiedCount === 1;
      if (!claimed && !(await settings.findOne({ key: SETTINGS_KEY }))) {
        try { await settings.insertOne({ key: SETTINGS_KEY, enabled: true, send_hour: cfg.send_hour, last_run_date: t.dateKey, last_run_at: new Date() }); claimed = true; } catch (_) {}
      }
      if (!claimed) return;
      const result = await runOnce({ source: 'schedule' });
      await settings.updateOne({ key: SETTINGS_KEY }, { $set: { last_result: { ...result, at: new Date() } } });
    } catch (e) { console.error('[daily-notify] tick error:', e && e.message); }
  }
  setInterval(tick, 5 * 60 * 1000).unref();
  setTimeout(tick, 20 * 1000).unref();

  async function adminOnly(req, res) {
    const admin = await getUserById(req.userId);
    if (!admin || admin.role !== 'admin') { res.status(403).json({ error: 'Admins only' }); return false; }
    return true;
  }

  // How many customers can actually receive a phone notification (push) right now.
  async function reach() {
    const total = await users.countDocuments({ role: { $ne: 'admin' } });
    const subIds = (await Subs.distinct('user_id')).filter((i) => ObjectId.isValid(i)).map((i) => new ObjectId(i));
    const withPush = subIds.length ? await users.countDocuments({ role: { $ne: 'admin' }, _id: { $in: subIds } }) : 0;
    const pushApi = getPushApi && getPushApi();
    return { customers: total, with_push: withPush, without_push: Math.max(0, total - withPush), push_enabled: !!(pushApi && pushApi.enabled) };
  }

  app.get('/api/admin/daily-notifications', auth, async (req, res) => {
    try { if (!(await adminOnly(req, res))) return; res.json({ ...(await getConfig()), ai_configured: aiConfigured(), reach: await reach() }); }
    catch (e) { res.status(500).json({ error: 'Failed to load settings' }); }
  });

  app.put('/api/admin/daily-notifications', auth, async (req, res) => {
    try {
      if (!(await adminOnly(req, res))) return;
      const hour = Number(req.body.send_hour);
      if (!Number.isInteger(hour) || hour < 7 || hour > 20) return res.status(400).json({ error: 'Choose an hour between 7 AM and 8 PM.' });
      await settings.updateOne({ key: SETTINGS_KEY }, { $set: { enabled: req.body.enabled !== false, send_hour: hour, sms_fallback: req.body.sms_fallback === true } }, { upsert: true });
      res.json({ ok: true, ...(await getConfig()) });
    } catch (e) { res.status(500).json({ error: 'Failed to save settings' }); }
  });

  app.post('/api/admin/daily-notifications/preview', auth, async (req, res) => {
    try { if (!(await adminOnly(req, res))) return; res.json({ ok: true, notices: await buildNotices() }); }
    catch (e) { res.status(500).json({ error: 'Failed to build preview' }); }
  });

  app.post('/api/admin/daily-notifications/send-now', auth, async (req, res) => {
    try {
      if (!(await adminOnly(req, res))) return;
      const result = await runOnce({ source: 'admin' });
      await settings.updateOne({ key: SETTINGS_KEY }, { $set: { last_result: { ...result, at: new Date() } } }, { upsert: true });
      res.json({ ok: true, ...result });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to send' }); }
  });

  return { runOnce };
}

module.exports = { setupDailyNotify };
