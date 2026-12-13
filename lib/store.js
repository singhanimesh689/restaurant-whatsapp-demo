// In-memory demo sessions with TTL cleanup and a hard cap. Nothing is persisted.
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SESSIONS = 2000;
const sessions = new Map();

function fresh(lang = 'en') {
  return {
    seq: 0, messages: [], orders: [], bookings: [], inbox: [],
    settings: { autoAdvance: true }, lang,
    cart: [], code: null, checkout: null, booking: null, awaiting: null, lastLines: null,
    alerts: [], points: 0, customer: { name: 'Demo customer (you)', phone: '+91 XXXXX XX789 (demo)' }, sampleCustomers: null,
    n: { order: 1024, booking: 101, inbox: 0, alert: 0 }, lastSeen: Date.now(),
  };
}

function get(id) {
  let s = sessions.get(id);
  if (!s) {
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value); // oldest inserted
    s = fresh();
    sessions.set(id, s);
  }
  s.lastSeen = Date.now();
  return s;
}

function reset(id) {
  const old = sessions.get(id);
  sessions.set(id, fresh(old ? old.lang : 'en'));
  return sessions.get(id);
}

setInterval(() => {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, s] of sessions) if (s.lastSeen < cutoff) sessions.delete(id);
}, 10 * 60 * 1000).unref();

module.exports = { get, reset, sessions };
