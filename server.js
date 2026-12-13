const path = require('path');
const express = require('express');
const R = require('./config/restaurant.json');
const store = require('./lib/store');
const bot = require('./lib/bot');
const ai = require('./lib/ai');

const PORT = Number(process.env.PORT) || 3000;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TEXT = 300;
const ACTION_RE = /^[a-z]+(:[\w .:+-]{0,40})?$/i;

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.use(express.json({ limit: '8kb' }));

// Sliding-window rate limiter per IP (in memory).
function rateLimiter({ max, windowMs }) {
  const hits = new Map();
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, times] of hits) if (!times.length || times[times.length - 1] < cutoff) hits.delete(ip);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || 'unknown';
    const times = (hits.get(ip) || []).filter((x) => x > now - windowMs);
    if (times.length >= max) {
      res.set('Retry-After', String(Math.ceil((times[0] + windowMs - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests. Please slow down.' });
    }
    times.push(now);
    hits.set(ip, times);
    next();
  };
}
const pollLimiter = rateLimiter({ max: 400, windowMs: 60 * 1000 }); // 2 views polling every 2 s = 60/min
const actionLimiter = rateLimiter({ max: Number(process.env.ACTION_RATE_MAX) || 120, windowMs: 60 * 1000 });

const page = (file) => (req, res) => res.sendFile(path.join(__dirname, 'public', file));
app.get('/health', (req, res) => res.json({ ok: true, ai: ai.enabled() ? 'gemini' : 'keywords' }));
app.get(['/', '/owner', '/whatsapp-demo'], page('index.html'));
app.get('/demo-review', page('demo-review.html')); // placeholder: never links to a real business
app.get('/api/config', (req, res) => res.json(R));

// Every /api/s/:id route: validate the session id and run due auto-statuses/reminders.
app.use('/api/s/:id', (req, res, next) => {
  if (!SESSION_ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid session id.' });
  req.s = store.get(req.params.id);
  bot.tick(req.s);
  next();
});
const since = (req) => Math.max(0, Number((req.body && req.body.since) ?? req.query.since) || 0);
const cleanText = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '');

app.get('/api/s/:id', pollLimiter, (req, res) => res.json(bot.view(req.s, since(req))));

app.post('/api/s/:id/chat', actionLimiter, async (req, res) => {
  const { text, action, label } = req.body || {};
  if (typeof text === 'string') {
    const tx = cleanText(text);
    if (!tx) return res.status(400).json({ error: 'Message is empty.' });
    if (tx.length > MAX_TEXT) return res.status(400).json({ error: `Message too long (max ${MAX_TEXT}).` });
    await bot.handle(req.s, { text: tx });
  } else if (typeof action === 'string' && ACTION_RE.test(action)) {
    await bot.handle(req.s, { action, label: cleanText(label).slice(0, 80) || null });
  } else return res.status(400).json({ error: 'Send text or a valid action.' });
  res.json(bot.view(req.s, since(req)));
});

app.post('/api/s/:id/pay', actionLimiter, (req, res) => {
  const { orderId } = req.body || {};
  if (typeof orderId !== 'string' || !bot.confirmPayment(req.s, orderId)) return res.status(409).json({ error: 'Nothing to pay for.' });
  res.json(bot.view(req.s, since(req)));
});

app.post('/api/s/:id/owner', actionLimiter, (req, res) => {
  const b = req.body || {};
  const s = req.s;
  let ok = true;
  switch (b.op) {
    case 'advance': ok = typeof b.orderId === 'string' && bot.advance(s, b.orderId, typeof b.to === 'string' ? b.to : undefined); break;
    case 'alert': ok = typeof b.alertId === 'string' && bot.alertAction(s, b.alertId, b.action); break;
    case 'booking': ok = typeof b.bookingId === 'string' && bot.bookingAction(s, b.bookingId, b.action); break;
    case 'reply': {
      const tx = cleanText(b.text);
      ok = tx.length > 0 && tx.length <= MAX_TEXT;
      if (ok) bot.ownerReply(s, tx);
      break;
    }
    case 'settings': s.settings.autoAdvance = Boolean(b.autoAdvance); break;
    case 'sample': bot.loadSample(s); break;
    case 'reset': req.s = store.reset(req.params.id); break;
    default: return res.status(400).json({ error: 'Unknown op.' });
  }
  if (!ok) return res.status(409).json({ error: 'Action not possible right now.' });
  res.json(bot.view(req.s, since(req)));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[server] error:', err.message);
  if (res.headersSent) return res.end();
  res.status(status).json({ error: status === 400 ? 'Bad request.' : status === 413 ? 'Request too large.' : 'Server error.' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`${R.name} demo on http://localhost:${PORT}  (AI: ${ai.enabled() ? `gemini ${ai.MODEL}` : 'keywords only'})`));
}
module.exports = app;
