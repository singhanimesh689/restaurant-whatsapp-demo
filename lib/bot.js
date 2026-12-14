// Restaurant WhatsApp bot: guided flow, cart, checkout, orders state machine, bookings.
// Works fully offline; ai.js is only consulted for free text the keyword parser can't map.
const R = require('../config/restaurant.json');
const { t } = require('./i18n');
const ai = require('./ai');

const ITEMS = new Map();
for (const c of R.categories) for (const it of c.items) ITEMS.set(it.id, { ...it, cat: c.id });

const FLOWS = {
  delivery: ['accepted', 'preparing', 'out_for_delivery', 'delivered'],
  pickup: ['accepted', 'preparing', 'ready', 'picked_up'],
  dinein: ['accepted', 'preparing', 'served'],
};
// Auto-advance delay measured from the previous status change, so owner taps reset the clock (no duplicates).
const AUTO_DELAY_MS = { accepted: 8000, preparing: 12000, out_for_delivery: 20000, delivered: 20000, ready: 20000, picked_up: 20000, served: 20000 };
const REMINDER_MS = 15000;
const AI_HISTORY = 12; // last ~6 turns (user + bot) sent to Gemini as context
const MAX_ALERTS = 30, MAX_MESSAGES = 300, MAX_ORDERS = 60, MAX_BOOKINGS = 40, MAX_INBOX = 100, MAX_CART_LINES = 30, MAX_QTY = 20;

const isFinal = (o) => FLOWS[o.mode] && o.status === FLOWS[o.mode][FLOWS[o.mode].length - 1];
const nm = (obj, lang) => (lang === 'hi' && obj.nameHi) || obj.name;

// ---------- time (Asia/Kolkata) ----------
const fmtTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
const fmtDay = (ms, lang) => new Date(ms).toLocaleDateString(lang === 'hi' ? 'hi-IN' : 'en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
const roundUp5 = (ms) => Math.ceil(ms / 300000) * 300000;

// ---------- messages ----------
function push(s, msg) {
  msg.seq = ++s.seq;
  msg.ts = Date.now();
  s.messages.push(msg);
  if (s.messages.length > MAX_MESSAGES) s.messages.splice(0, s.messages.length - MAX_MESSAGES);
  return msg;
}
const bot = (s, text, extra = {}) => push(s, { from: 'bot', text, ...extra });
const btn = (s, key, id, vars) => ({ id, title: t(s.lang, key, vars) });
const homeBtn = (s) => btn(s, 'home', 'home');

// ---------- cart ----------
function lineViews(cart) {
  return cart.filter((l) => ITEMS.has(l.id)).map((l) => {
    const it = ITEMS.get(l.id);
    return { id: it.id, name: it.name, nameHi: it.nameHi, price: it.price, qty: l.qty };
  });
}

function totals(lines, mode, code, redeem) {
  const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
  const o = R.offer;
  const discount = code === o.code && subtotal >= o.minSubtotal ? Math.round((subtotal * o.percent) / 100) : 0;
  const pointsOff = redeem === 'off100' ? Math.min(REWARDS.off100.off, subtotal - discount) : 0;
  const packing = !lines.length || mode === 'dinein' ? 0 : R.packingFee;
  const delivery = lines.length && (mode === 'delivery' || !mode) && subtotal < R.freeDeliveryAbove ? R.deliveryFee : 0;
  return { subtotal, discount, code: discount ? code : null, pointsOff, packing, delivery, total: subtotal - discount - pointsOff + packing + delivery };
}

// ---------- loyalty ----------
// 1 point per ₹10 of the order total (floor). Rewards are redeemed at checkout and deducted when the order is placed.
const REWARDS = { dessert: { points: 200, item: 'gulab_jamun' }, off100: { points: 500, off: 100 } };
const pointsFor = (total) => Math.floor(total / 10);

/** Cart lines plus a ₹0 reward dessert line when that reward is chosen. */
function billLines(s, redeem) {
  const lines = lineViews(s.cart);
  if (redeem === 'dessert') {
    const it = ITEMS.get(REWARDS.dessert.item);
    lines.push({ id: it.id, name: `${it.name} · reward`, nameHi: `${it.nameHi} · इनाम`, price: 0, qty: 1, reward: true });
  }
  return lines;
}

function showPoints(s) {
  bot(s, t(s.lang, 'pointsMsg', { points: s.points }), { buttons: [btn(s, 'viewMenu', 'menu'), homeBtn(s)] });
}

function addItems(s, items) {
  const added = [];
  for (const { id, qty } of items) {
    if (!ITEMS.has(id)) continue;
    const q = Math.max(1, Math.min(MAX_QTY, Math.floor(Number(qty)) || 1));
    const line = s.cart.find((l) => l.id === id);
    if (line) line.qty = Math.min(MAX_QTY, line.qty + q);
    else if (s.cart.length < MAX_CART_LINES) s.cart.push({ id, qty: q });
    else continue;
    added.push({ id, qty: q });
  }
  if (!added.length) return false;
  const text = added.length === 1
    ? t(s.lang, 'added', { qty: added[0].qty, item: nm(ITEMS.get(added[0].id), s.lang) })
    : t(s.lang, 'addedMany', { list: added.map((a) => `${a.qty} × ${nm(ITEMS.get(a.id), s.lang)}`).join(', ') });
  bot(s, text, { buttons: [btn(s, 'viewCart', 'cart'), btn(s, 'addMore', 'menu'), btn(s, 'checkout', 'checkout')] });
  return true;
}

function changeQty(s, op, id) {
  const line = s.cart.find((l) => l.id === id);
  if (!line) return;
  if (op === 'inc') line.qty = Math.min(MAX_QTY, line.qty + 1);
  if (op === 'dec') line.qty -= 1;
  if (op === 'rm' || line.qty <= 0) s.cart = s.cart.filter((l) => l !== line);
}

function showCart(s) {
  const lines = lineViews(s.cart);
  if (!lines.length) return bot(s, t(s.lang, 'cartEmpty'), { buttons: [btn(s, 'viewMenu', 'menu'), btn(s, 'offers', 'offers')] });
  bot(s, t(s.lang, 'cartTitle'), {
    card: { kind: 'cart', lines, totals: totals(lines, null, s.code), note: t(s.lang, 'feeNote', { free: R.freeDeliveryAbove }) },
    buttons: [btn(s, 'addMore', 'menu'), btn(s, 'checkout', 'checkout')],
  });
}

// ---------- flow steps ----------
function home(s) {
  bot(s, t(s.lang, 'welcome', { name: nm(R, s.lang), hours: R.hours }), {
    buttons: [btn(s, 'menuOrder', 'menu'), btn(s, 'book', 'book'), btn(s, 'offers', 'offers')],
  });
  const row = (key, id) => ({ id, title: t(s.lang, key) });
  bot(s, t(s.lang, 'moreHelp'), {
    list: { button: t(s.lang, 'options'), sections: [{ title: t(s.lang, 'options'), rows: [row('track', 'track'), row('myPoints', 'points'), row('viewCart', 'cart'), row('talk', 'talk')] }] },
  });
}

function menu(s) {
  bot(s, t(s.lang, 'menuIntro'), {
    list: {
      button: t(s.lang, 'viewMenu'),
      sections: [{ title: t(s.lang, 'categories'), rows: R.categories.map((c) => ({ id: `cat:${c.id}`, title: nm(c, s.lang), description: c.items.slice(0, 3).map((i) => nm(i, s.lang)).join(', ') })) }],
    },
  });
}

function category(s, id) {
  const c = R.categories.find((x) => x.id === id);
  if (!c) return menu(s);
  bot(s, t(s.lang, 'catIntro', { cat: nm(c, s.lang) }), {
    list: {
      button: t(s.lang, 'chooseDish'),
      sections: [{ title: nm(c, s.lang), rows: c.items.map((i) => ({ id: `item:${i.id}`, title: nm(i, s.lang), description: `₹${i.price}${i.desc ? ' · ' + (s.lang === 'hi' ? i.descHi : i.desc) : ''}` })) }],
    },
    buttons: [btn(s, 'viewCart', 'cart'), btn(s, 'categories', 'menu')],
  });
}

function askQty(s, id) {
  const it = ITEMS.get(id);
  if (!it) return menu(s);
  bot(s, t(s.lang, 'howMany', { item: nm(it, s.lang), price: it.price }), {
    buttons: [1, 2, 3].map((q) => ({ id: `qty:${id}:${q}`, title: String(q) })),
  });
}

function checkout(s) {
  if (!s.cart.length) return showCart(s);
  s.checkout = {};
  bot(s, t(s.lang, 'howReceive'), { buttons: [btn(s, 'mDelivery', 'mode:delivery'), btn(s, 'mPickup', 'mode:pickup'), btn(s, 'mDinein', 'mode:dinein')] });
}

function chooseMode(s, mode) {
  if (!FLOWS[mode] || !s.cart.length) return checkout(s);
  s.checkout = { mode };
  if (mode === 'delivery') {
    return bot(s, t(s.lang, 'askLocality'), {
      list: { button: t(s.lang, 'chooseArea'), sections: [{ title: t(s.lang, 'areas'), rows: R.localities.map((l) => ({ id: `loc:${l}`, title: l })) }] },
    });
  }
  if (mode === 'dinein') {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: `table:T${n}`, title: t(s.lang, 'table', { n }) }));
    rows.push({ id: 'table:15', title: t(s.lang, 'arriving', { m: 15 }) }, { id: 'table:30', title: t(s.lang, 'arriving', { m: 30 }) });
    return bot(s, t(s.lang, 'askTable'), { list: { button: t(s.lang, 'chooseTable'), sections: [{ title: t(s.lang, 'tables'), rows }] } });
  }
  summary(s);
}

function eta(mode, from = Date.now()) {
  const ready = roundUp5(from + R.prepMinutes * 60000);
  return { readyAt: ready, at: mode === 'delivery' ? ready + R.deliveryMinutes * 60000 : ready };
}

function etaText(s, mode, e) {
  if (mode === 'delivery') return t(s.lang, 'etaDelivery', { prep: R.prepMinutes, time: fmtTime(e.at) });
  return t(s.lang, mode === 'pickup' ? 'etaPickup' : 'etaDinein', { time: fmtTime(e.at) });
}

function summary(s) {
  const co = s.checkout;
  if (!co || !co.mode || !s.cart.length) return checkout(s);
  if (co.redeem === undefined && s.points >= REWARDS.dessert.points) {
    const buttons = [btn(s, 'rDessert', 'redeem:dessert')];
    if (s.points >= REWARDS.off100.points) buttons.push(btn(s, 'rOff', 'redeem:off100'));
    buttons.push(btn(s, 'rNone', 'redeem:none'));
    return bot(s, t(s.lang, 'redeemAsk', { points: s.points }), { buttons });
  }
  const lines = billLines(s, co.redeem);
  const tot = totals(lines, co.mode, s.code, co.redeem);
  const e = eta(co.mode);
  co.eta = e;
  const where = co.mode === 'delivery' ? `${co.address}, ${co.locality}` : co.mode === 'dinein' ? co.tableLabel : '';
  bot(s, `${t(s.lang, 'orderSummary')}\n${etaText(s, co.mode, e)}`, {
    card: { kind: 'bill', lines, totals: tot, mode: co.mode, where },
    buttons: [btn(s, 'payUpi', 'pay:upi'), btn(s, co.mode === 'delivery' ? 'payCod' : 'payCounter', 'pay:cod'), btn(s, 'addMore', 'menu')],
  });
}

function createOrder(s, payment) {
  const co = s.checkout;
  const redeem = REWARDS[co.redeem] && s.points >= REWARDS[co.redeem].points ? co.redeem : null;
  const lines = billLines(s, redeem);
  const o = {
    id: `pay${Date.now().toString(36)}${s.seq}`, createdAt: Date.now(), lines, totals: totals(lines, co.mode, s.code, redeem), mode: co.mode, redeem,
    locality: co.locality || null, address: co.address || null, table: co.tableLabel || null, eta: co.eta || eta(co.mode),
    payment, paid: false, status: payment === 'upi' ? 'awaiting_payment' : 'placed', history: [], lastChangeAt: Date.now(),
  };
  s.orders.push(o);
  if (s.orders.length > MAX_ORDERS) s.orders.splice(0, s.orders.length - MAX_ORDERS);
  return o;
}

function placeOrder(s, o) {
  o.id = `${R.orderPrefix}${s.n.order++}`;
  o.no = `#${o.id}`;
  o.rider = R.riders[(s.n.order - 1025) % R.riders.length];
  o.status = 'placed';
  o.createdAt = o.lastChangeAt = Date.now();
  o.history.push({ status: 'placed', at: o.createdAt });
  // Points: re-check the balance at placement (a pending UPI order may be stale), deduct, then earn on the paid total.
  if (o.redeem && s.points < REWARDS[o.redeem].points) {
    o.lines = o.lines.filter((l) => !l.reward);
    o.redeem = null;
    o.totals = totals(o.lines, o.mode, o.totals.code);
  }
  o.pointsUsed = o.redeem ? REWARDS[o.redeem].points : 0;
  o.pointsEarned = pointsFor(o.totals.total);
  s.points += o.pointsEarned - o.pointsUsed;
  s.lastLines = o.lines.filter((l) => !l.reward).map((l) => ({ id: l.id, qty: l.qty }));
  s.cart = [];
  s.code = null;
  s.checkout = null;
  const payKey = o.payment === 'upi' ? 'paid' : o.mode === 'delivery' ? 'cod' : 'counter';
  bot(s, `${t(s.lang, 'receipt', { no: o.no })}\n${etaText(s, o.mode, o.eta)}`, {
    card: { kind: 'receipt', no: o.no, lines: o.lines, totals: o.totals, mode: o.mode, payment: t(s.lang, payKey), note: t(s.lang, 'gstNote'), time: fmtTime(o.createdAt),
      points: t(s.lang, 'pointsEarned', { earned: o.pointsEarned, balance: s.points }) + (o.pointsUsed ? ` · ${t(s.lang, 'pointsUsed', { used: o.pointsUsed })}` : '') },
    buttons: [btn(s, 'track', 'track'), homeBtn(s)],
  });
}

function pay(s, method) {
  if (!s.checkout || !s.checkout.mode || !s.cart.length) return showCart(s);
  if (s.checkout.mode === 'delivery' && !s.checkout.address) return chooseMode(s, 'delivery');
  if (method === 'upi') {
    // Fresh pending order from the current cart; older unpaid ones are dropped. Real order no. is assigned on payment.
    s.orders = s.orders.filter((x) => x.status !== 'awaiting_payment');
    return payMsg(s, createOrder(s, 'upi'));
  }
  placeOrder(s, createOrder(s, 'cod'));
}

// The `pay` payload makes the client open its simulated UPI sheet (the demo's stand-in for a QR).
function payMsg(s, o, prefix = '') {
  return bot(s, prefix + t(s.lang, 'payPrompt', { amount: o.totals.total, upi: R.upiId }), {
    pay: { orderId: o.id, amount: o.totals.total, upi: R.upiId, payee: R.name },
    buttons: [{ id: `openpay:${o.id}`, title: t(s.lang, 'payNow') }],
  });
}

/** "How do I pay?" / "send QR": re-open a pending UPI payment, else explain the options with the next useful buttons. */
function payInfo(s, qr) {
  const note = qr ? `${t(s.lang, 'qrNote', { upi: R.upiId })}\n\n` : '';
  const pending = s.checkout && s.orders.find((o) => o.status === 'awaiting_payment');
  if (pending) return payMsg(s, pending, note);
  const co = s.checkout;
  const ready = co && co.mode && s.cart.length && (co.mode !== 'delivery' || co.address);
  const buttons = ready ? [btn(s, 'payUpi', 'pay:upi'), btn(s, co.mode === 'delivery' ? 'payCod' : 'payCounter', 'pay:cod')]
    : s.cart.length ? [btn(s, 'checkout', 'checkout'), btn(s, 'viewCart', 'cart')] : [btn(s, 'viewMenu', 'menu')];
  bot(s, note + t(s.lang, 'payInfo', { upi: R.upiId }), { buttons });
}

const activeOrder = (s) => [...s.orders].reverse().find((x) => !x.sample && x.status !== 'awaiting_payment');

function etaInfo(s) {
  const o = activeOrder(s);
  if (o && !isFinal(o)) return track(s); // track shows the live order's ETA
  bot(s, t(s.lang, 'etaGeneral', { prep: R.prepMinutes, total: R.prepMinutes + R.deliveryMinutes }), { buttons: [btn(s, 'menuOrder', 'menu'), homeBtn(s)] });
}

/** Cancel whatever is pending; a placed order is only flagged to the restaurant (no 'cancelled' status in FLOWS). */
function cancel(s) {
  if (s.booking) { s.booking = null; return bot(s, t(s.lang, 'bookCancelled'), { buttons: [homeBtn(s)] }); }
  if (s.cart.length || s.checkout) {
    s.cart = [];
    s.checkout = null;
    s.orders = s.orders.filter((o) => o.status !== 'awaiting_payment');
    return bot(s, t(s.lang, 'cancelCart'), { buttons: [btn(s, 'viewMenu', 'menu'), homeBtn(s)] });
  }
  const o = activeOrder(s);
  if (!o || isFinal(o)) return bot(s, t(s.lang, 'cancelNothing'), { buttons: [btn(s, 'viewMenu', 'menu'), homeBtn(s)] });
  const buttons = [btn(s, 'talk', 'talk'), btn(s, 'track', 'track')];
  if (o.status === 'placed') {
    addInbox(s, 'request', `(Customer asked to cancel order ${o.no})`);
    return bot(s, t(s.lang, 'cancelAsked', { no: o.no }), { buttons });
  }
  bot(s, t(s.lang, 'cancelTooLate', { no: o.no, status: t(s.lang, `stl_${o.status}`) }), { buttons });
}

/** "delivery chahiye" / "pickup karunga": go straight to that mode when the cart has food, else explain it. */
function pref(s, mode) {
  if (!FLOWS[mode]) return home(s);
  if (s.cart.length) return chooseMode(s, mode);
  const vars = { areas: R.localities.filter((l) => l !== 'Other').join(', '), fee: R.deliveryFee, free: R.freeDeliveryAbove, total: R.prepMinutes + R.deliveryMinutes, prep: R.prepMinutes, hours: R.hours };
  bot(s, t(s.lang, `pref_${mode}`, vars), { buttons: [btn(s, 'viewMenu', 'menu'), mode === 'dinein' ? btn(s, 'book', 'book') : btn(s, 'offers', 'offers')] });
}

function removeItems(s, items) {
  const names = [];
  for (const { id } of items) {
    if (!s.cart.some((l) => l.id === id)) continue;
    s.cart = s.cart.filter((l) => l.id !== id);
    names.push(nm(ITEMS.get(id), s.lang));
  }
  if (names.length) bot(s, t(s.lang, 'removed', { list: names.join(', ') }));
  showCart(s);
}

/** Simulated UPI success. Returns false if the order isn't awaiting payment in this session. */
function confirmPayment(s, orderId) {
  const o = s.orders.find((x) => x.id === orderId);
  if (!o || o.status !== 'awaiting_payment') return false;
  o.paid = true;
  o.paidAt = Date.now();
  placeOrder(s, o);
  return true;
}

// ---------- order state machine (shared by owner taps and auto timer) ----------
function advance(s, orderId, to) {
  const o = s.orders.find((x) => x.id === orderId);
  if (!o || o.status === 'awaiting_payment' || o.sample) return false;
  const flow = FLOWS[o.mode];
  const next = flow[flow.indexOf(o.status) + 1];
  if (!next || (to && to !== next)) return false; // only the next step: a stale double tap is a no-op
  o.status = next;
  o.lastChangeAt = Date.now();
  o.history.push({ status: next, at: o.lastChangeAt });
  bot(s, t(s.lang, `st_${next}`, { no: o.no, rider: o.rider.name, phone: o.rider.phone }), { push: true, status: next, orderId: o.id });
  if (isFinal(o)) {
    if (o.payment === 'cod') o.paid = true;
    bot(s, t(s.lang, 'rateAsk'), {
      push: true,
      list: { button: t(s.lang, 'rate'), sections: [{ title: t(s.lang, 'ratings'), rows: [5, 4, 3, 2, 1].map((n) => ({ id: `rate:${o.id}:${n}`, title: '⭐'.repeat(n), description: t(s.lang, `r${n}`) })) }] },
    });
  }
  return true;
}

function tick(s, now = Date.now()) {
  if (s.settings.autoAdvance) {
    for (const o of s.orders) {
      if (o.sample || o.status === 'awaiting_payment' || isFinal(o)) continue;
      const flow = FLOWS[o.mode];
      const next = flow[flow.indexOf(o.status) + 1];
      if (now - o.lastChangeAt >= AUTO_DELAY_MS[next]) advance(s, o.id, next);
    }
  }
  for (const b of s.bookings) {
    if (b.reminderAt && !b.reminded && now >= b.reminderAt) {
      b.reminded = true;
      bot(s, t(s.lang, 'reminder', { id: b.id, date: b.date, time: b.time, guests: b.guests }), { push: true });
    }
  }
}

function rate(s, orderId, n) {
  const o = s.orders.find((x) => x.id === orderId);
  const stars = Math.max(1, Math.min(5, Number(n) || 0));
  if (!o || !isFinal(o)) return home(s);
  o.rating = stars;
  if (stars >= 4) {
    return bot(s, t(s.lang, 'thanksHigh', { stars: '⭐'.repeat(stars) }), {
      buttons: [{ id: 'review', title: t(s.lang, 'reviewBtn'), url: '/demo-review' }, btn(s, 'reorder', 'reorder'), homeBtn(s)],
    });
  }
  // 1-3 stars: one alert per order (re-rating updates it), next free text becomes the complaint.
  let a = s.alerts.find((x) => x.orderId === o.id);
  if (!a) {
    a = { id: `AL${++s.n.alert}`, orderId: o.id, no: o.no, complaint: null, status: 'open', called: false, at: Date.now() };
    s.alerts.push(a);
    if (s.alerts.length > MAX_ALERTS) s.alerts.splice(0, s.alerts.length - MAX_ALERTS);
  }
  a.rating = stars;
  a.status = 'open';
  s.awaiting = 'complaint';
  s.complaintFor = a.id;
  bot(s, t(s.lang, 'sorryLow', { stars: '⭐'.repeat(stars) }));
}

function alertAction(s, id, action) {
  const a = s.alerts.find((x) => x.id === id);
  if (!a || a.status !== 'open') return false;
  if (action === 'called') a.called = true;
  else if (action === 'resolved') a.status = 'resolved';
  else return false;
  return true;
}

function reorder(s) {
  if (!s.lastLines) return bot(s, t(s.lang, 'noLast'), { buttons: [btn(s, 'viewMenu', 'menu')] });
  s.cart = s.lastLines.filter((l) => ITEMS.has(l.id)).map((l) => ({ ...l }));
  bot(s, t(s.lang, 'reordered'));
  showCart(s);
}

function track(s) {
  const o = [...s.orders].reverse().find((x) => !x.sample && x.status !== 'awaiting_payment');
  if (!o) return bot(s, t(s.lang, 'noOrder'), { buttons: [btn(s, 'viewMenu', 'menu')] });
  const modeKey = { delivery: 'mDelivery', pickup: 'mPickup', dinein: 'mDinein' }[o.mode];
  bot(s, t(s.lang, 'trackMsg', { no: o.no, mode: t(s.lang, modeKey), status: t(s.lang, `stl_${o.status}`) }) + (isFinal(o) ? '' : `\n${etaText(s, o.mode, o.eta)}`), {
    buttons: [btn(s, 'talk', 'talk'), homeBtn(s)],
  });
}

function offers(s) {
  const th = ITEMS.get(R.thaliOfTheDay);
  bot(s, t(s.lang, 'offersMsg', { offer: s.lang === 'hi' ? R.offer.titleHi : s.lang === 'hinglish' ? R.offer.titleHinglish : R.offer.title, thali: nm(th, s.lang), price: th.price, desc: s.lang === 'hi' ? th.descHi : th.desc }), {
    buttons: [btn(s, 'applyCode', `code:${R.offer.code}`, { code: R.offer.code }), btn(s, 'orderThali', `item:${th.id}`), btn(s, 'viewMenu', 'menu')],
  });
}

function applyCode(s, code) {
  if (String(code).toUpperCase() !== R.offer.code) return offers(s);
  s.code = R.offer.code;
  const sub = totals(lineViews(s.cart), null, null).subtotal;
  let text = t(s.lang, 'codeApplied', { code: R.offer.code, pct: R.offer.percent, min: R.offer.minSubtotal });
  if (sub < R.offer.minSubtotal) text += '\n' + t(s.lang, 'codeMin', { need: R.offer.minSubtotal - sub, code: R.offer.code });
  bot(s, text, { buttons: [btn(s, 'viewCart', 'cart'), btn(s, 'viewMenu', 'menu')] });
}

function talk(s) {
  s.awaiting = 'talk';
  addInbox(s, 'request', '(Customer asked to talk to the restaurant)');
  bot(s, t(s.lang, 'talkMsg', { phone: R.phone }));
}

function addInbox(s, kind, text) {
  s.inbox.push({ id: ++s.n.inbox, kind, text, at: Date.now() });
  if (s.inbox.length > MAX_INBOX) s.inbox.splice(0, s.inbox.length - MAX_INBOX);
}

// ---------- bookings ----------
function bookStart(s) {
  s.booking = {};
  bot(s, t(s.lang, 'bookDate'), { buttons: [btn(s, 'today', 'bdate:0'), btn(s, 'tomorrow', 'bdate:1'), btn(s, 'dayAfter', 'bdate:2')] });
}

function bookDate(s, d) {
  const idx = Math.max(0, Math.min(2, Number(d) || 0));
  const label = t(s.lang, ['today', 'tomorrow', 'dayAfter'][idx]);
  s.booking = { date: `${label}, ${fmtDay(Date.now() + idx * 86400000, s.lang)}` };
  bot(s, t(s.lang, 'bookTime'), { list: { button: t(s.lang, 'chooseTime'), sections: [{ title: t(s.lang, 'slots'), rows: R.timeSlots.map((x) => ({ id: `btime:${x}`, title: x })) }] } });
}

function bookTime(s, time) {
  if (!s.booking || !s.booking.date) return bookStart(s);
  if (!R.timeSlots.includes(time)) return bookDate(s, 0);
  s.booking.time = time;
  bot(s, t(s.lang, 'bookGuests'), {
    list: { button: t(s.lang, 'options'), sections: [{ title: t(s.lang, 'options'), rows: R.guestOptions.map((g) => ({ id: `bguests:${g}`, title: t(s.lang, 'guestsRow', { g }) })) }] },
  });
}

function bookGuests(s, g) {
  if (!s.booking || !s.booking.time) return bookStart(s);
  if (!R.guestOptions.includes(g)) return bookTime(s, s.booking.time);
  s.booking.guests = g;
  s.awaiting = 'bname';
  bot(s, t(s.lang, 'bookName'));
}

function bookAskConfirm(s, name) {
  s.booking.name = name;
  bot(s, t(s.lang, 'bookConfirmQ', s.booking), { buttons: [btn(s, 'confirm', 'bconfirm'), btn(s, 'cancel', 'bcancel')] });
}

function bookConfirm(s) {
  const b = s.booking;
  if (!b || !b.name) return bookStart(s);
  const booking = { id: `#BK${s.n.booking++}`, ...b, status: 'booked', createdAt: Date.now(), reminderAt: Date.now() + REMINDER_MS };
  s.bookings.push(booking);
  if (s.bookings.length > MAX_BOOKINGS) s.bookings.splice(0, s.bookings.length - MAX_BOOKINGS);
  s.booking = null;
  bot(s, t(s.lang, 'bookDone', { ...booking, rname: nm(R, s.lang) }), { buttons: [btn(s, 'viewMenu', 'menu'), homeBtn(s)] });
}

function bookingAction(s, id, action) {
  const b = s.bookings.find((x) => x.id === id);
  if (!b || b.sample) return false;
  if (action === 'confirm' && b.status === 'booked') {
    b.status = 'confirmed';
    bot(s, t(s.lang, 'bookConfirmedByOwner', b), { push: true });
  } else if (action === 'seat' && b.status !== 'seated') {
    b.status = 'seated';
    b.reminded = true; // already here, no reminder needed
    bot(s, t(s.lang, 'seated', b), { push: true });
  } else return false;
  return true;
}

function ownerReply(s, text) {
  addInbox(s, 'reply', text);
  bot(s, text, { agent: t(s.lang, 'agent'), push: true });
}

// ---------- actions (button / list ids) ----------
function act(s, action) {
  const [k, ...rest] = String(action).split(':');
  const v = rest.join(':');
  if (k !== 'lang') s.awaiting = null;
  switch (k) {
    case 'home': return home(s);
    case 'menu': return menu(s);
    case 'cat': return category(s, v);
    case 'item': return askQty(s, v);
    case 'qty': { const [id, q] = v.split(':'); return addItems(s, [{ id, qty: q }]) || menu(s); }
    case 'cart': return showCart(s);
    case 'inc': case 'dec': case 'rm': return changeQty(s, k, v); // silent: the live cart card re-renders
    case 'checkout': return checkout(s);
    case 'mode': return chooseMode(s, v);
    case 'loc':
      if (!s.checkout || s.checkout.mode !== 'delivery' || !R.localities.includes(v)) return chooseMode(s, 'delivery');
      s.checkout.locality = v;
      s.awaiting = 'address';
      return bot(s, t(s.lang, 'askAddress'));
    case 'table': {
      if (!s.checkout || s.checkout.mode !== 'dinein') return chooseMode(s, 'dinein');
      s.checkout.tableLabel = v.startsWith('T') ? t(s.lang, 'table', { n: v.slice(1) }) : t(s.lang, 'arriving', { m: Number(v) || 15 });
      return summary(s);
    }
    case 'pay': return pay(s, v);
    case 'track': return track(s);
    case 'offers': return offers(s);
    case 'code': return applyCode(s, v);
    case 'talk': return talk(s);
    case 'rate': { const [oid, n] = v.split(':'); return rate(s, oid, n); }
    case 'reorder': return reorder(s);
    case 'review': return bot(s, t(s.lang, 'reviewLink'), { buttons: [{ id: 'review', title: t(s.lang, 'reviewBtn'), url: '/demo-review' }] });
    case 'points': return showPoints(s);
    case 'redeem':
      if (!s.checkout || !s.checkout.mode) return checkout(s);
      s.checkout.redeem = REWARDS[v] && s.points >= REWARDS[v].points ? v : null;
      return summary(s);
    case 'book': return bookStart(s);
    case 'bdate': return bookDate(s, v);
    case 'btime': return bookTime(s, v);
    case 'bguests': return bookGuests(s, v);
    case 'bconfirm': return bookConfirm(s);
    case 'bcancel': s.booking = null; return bot(s, t(s.lang, 'bookCancelled'), { buttons: [homeBtn(s)] });
    case 'payinfo': return payInfo(s, false);
    case 'qr': return payInfo(s, true);
    case 'eta': return etaInfo(s);
    case 'hours': return bot(s, t(s.lang, 'hoursMsg', { hours: R.hours }), { buttons: [btn(s, 'menuOrder', 'menu'), btn(s, 'book', 'book')] });
    case 'location':
      return bot(s, t(s.lang, 'locationMsg', { name: nm(R, s.lang), address: s.lang === 'hi' ? R.addressHi : R.address, hours: R.hours, areas: R.localities.filter((l) => l !== 'Other').join(', ') }), {
        buttons: [btn(s, 'menuOrder', 'menu'), btn(s, 'book', 'book'), btn(s, 'talk', 'talk')],
      });
    case 'cancel': return cancel(s);
    case 'pref': return pref(s, v);
    case 'thanks': return bot(s, t(s.lang, 'thanksReply'), { buttons: [btn(s, 'menuOrder', 'menu'), btn(s, 'track', 'track'), homeBtn(s)] });
    case 'lang':
      s.lang = v === 'hi' || v === 'hinglish' ? v : 'en';
      bot(s, t(s.lang, 'langSet'));
      return home(s);
    default: return home(s);
  }
}

// ---------- free text: keywords first (instant, offline), Gemini only if nothing matched ----------
// Devanagari spelling variants collapse to one form: nukta dropped (ड़→ड, फ़→फ), chandrabindu→anusvara, ऑ/ॉ→ओ/ो.
const normDeva = (x) => x.normalize('NFD').replace(/़/g, '').replace(/ँ/g, 'ं').replace(/ॉ/g, 'ो').replace(/ऑ/g, 'ओ').normalize('NFC');
/** Lowercase, unify Devanagari variants, squash stretched letters ("menuuu"), strip punctuation/emoji. */
const norm = (x) => normDeva(String(x).toLowerCase()).replace(/([a-z])\1{2,}/g, '$1').replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

// Language of a free-text message: Devanagari → 'hi'; more Roman-Hindi than English words → 'hinglish'; the reverse → 'en';
// otherwise null (numbers, dish names, "ok") so the session language stays as it was.
// Words that are also English or quantities (do, to, me, main, hi, he, in, ek...) are deliberately in neither list.
const HINGLISH_WORDS = new Set(`kya kyaa kia hai hain hein ho hu hoon hun tha thi kitna kitni kitne ktna ktni chahiye chahie chaiye chahiya chahte chahta chahti
  kar kr karo kro karna krna karni krni karne karein karen kariye kijiye karu karun karunga karungi karenge kardo krdo dedo dena dijiye de le lena lunga lenge lene
  dikhao dikhaao dikha dikhaiye dikhaye dikhado batao btao bataiye bata bta batado bhejo bhej bhejiye bhejna mangwana mangwani mangana mangwao
  mujhe muje mujhko hume humein hamein hum ham aap aapka aapki aapke apna apni apne mera meri mere hamara hamari hamare tum tera
  aaj kal parson abhi jaldi der raat subah shaam kab kahan kaha kahaan kidhar kaise kese kaisa kaun kaunsa konsa kyun kyon
  aur bhi nahi nahin nhi mat haan han ji na ka ki ke ko se pe par tak wala wali wale liye saath sath mein mai yeh ye woh wo yahan wahan
  aaunga aunga aaungi aayega ayega aayegi ayegi aaega aega lagega lagegi lgega lagta lagti hoga hogi hoge hua hui hue gaya gayi gya raha rahi rahe
  milega milegi khulta khulti khula khulega baje samay khana khaana paise paisa shukriya shukria dhanyavad dhanyawad dhanyavaad dhanyawaad
  madad baat chalo theek thik accha acha achha zyada jyada thoda sab kuch kuchh pata ghar khud bhai bhaiya yaar kripya dobara phir fir wapas
  band bolo suno pakka bilkul bas itna itni sirf hata hatao nikal`.split(/\s+/));
const ENGLISH_WORDS = new Set(`i im my mine you your the is are was were what whats which show want wanna need would like can could how much many long
  where when will with for and of get give send tell have has does did it its this that there here today tomorrow again any some yes no not from an a
  be am we us our should`.split(/\s+/));
function detectLang(text) {
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  let h = 0, e = 0;
  const n = norm(text);
  for (const w of n.split(' ')) if (HINGLISH_WORDS.has(w)) h++; else if (ENGLISH_WORDS.has(w)) e++;
  if (/(^| )(ek|do|teen|char|chaar|paanch|panch|chhe|saat|aath|nau|das) plate( |$)/.test(n)) h++; // "do plate dal" is Hinglish; bare "do naan" stays neutral
  return h > e ? 'hinglish' : e > h ? 'en' : null;
}

const NUM = {};
for (const [k, v] of Object.entries({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10,
  'एक': 1, 'दो': 2, 'तीन': 3, 'चार': 4, 'पांच': 5, 'पाँच': 5, 'छह': 6, 'छः': 6, 'छे': 6, 'सात': 7, 'आठ': 8, 'नौ': 9, 'दस': 10,
})) NUM[normDeva(k)] = v;
const EXTRA_ALIASES = {
  butter_naan: ['naan', 'nan', 'नान'], tandoori_roti: ['roti', 'रोटी'], masala_chai: ['chai', 'tea', 'चाय'], masala_chaas: ['chaas', 'chhach', 'छाछ'],
  cold_drink: ['coke', 'pepsi', 'cold drinks', 'colddrink'], veg_biryani: ['biryani', 'बिरयानी'], special_thali: ['thali', 'थाली'],
  dal_tadka: ['dal', 'दाल'], paneer_butter_masala: ['pbm', 'butter paneer'], lachha_paratha: ['paratha', 'पराठा'], gulab_jamun: ['gulabjamun', 'jamun'],
};
const ALIASES = [];
for (const it of ITEMS.values()) {
  const names = [it.name, it.nameHi, ...(EXTRA_ALIASES[it.id] || [])].map((n) => norm(n.replace(/\s*\(\d+\)/, '')));
  for (const a of new Set(names)) ALIASES.push({ a, id: it.id });
}
ALIASES.sort((x, y) => y.a.length - x.a.length); // longest first so "butter naan" wins over "naan"

const escRe = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const QTY = `\\d+|${Object.keys(NUM).map(escRe).join('|')}`;
const PLATE = '(?:plates?|प्लेट)';
// Quantity before the dish ("2 naan", "do plate dal") or after it ("paneer butter masala 2 plate", "naan 3" at the end / before "aur").
const ITEM_RE = new Map(ALIASES.map(({ a }) => [a, new RegExp(
  `(^|[^\\p{L}\\p{M}])(?:(${QTY})\\s*(?:x|${PLATE})?\\s*)?${escRe(a)}(?![\\p{L}\\p{M}])(?:\\s+(${QTY})\\s*${PLATE}|\\s+(\\d+)(?=\\s*(?:$|aur|and|और)))?`, 'u')]));
/** Dishes + quantities from already-normalised text, in text order. */
function parseItems(text) {
  let rest = ` ${text} `;
  const found = [];
  for (const { a, id } of ALIASES) {
    const m = rest.match(ITEM_RE.get(a));
    if (!m) continue;
    const qtyWord = m[2] || m[3] || m[4];
    const qty = qtyWord ? Number(qtyWord) || NUM[qtyWord] : 1;
    const f = found.find((x) => x.id === id);
    if (f) f.qty += qty; else found.push({ id, qty, at: m.index });
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
  }
  return found.sort((x, y) => x.at - y.at).map(({ id, qty }) => ({ id, qty })); // text order
}

// Whole-word match for Roman and Devanagari alike (JS \b is ASCII-only). Patterns are normalised like the input.
const w = (...alts) => `(?<![\\p{L}\\p{M}\\p{N}])(?:${alts.join('|')})(?![\\p{L}\\p{M}\\p{N}])`;
const rx = (...srcs) => new RegExp(normDeva(srcs.join('|')), 'u');
const DV = '[\\p{L}\\p{M}]*'; // rest of a Devanagari word: खुल→खुलती/खुलता
const ORDER = w('order', 'ordr', 'oder', 'ऑर्डर', 'आर्डर');
const WHERE = w('kahan', 'kaha', 'kahaan', 'kidhar', 'where', 'कहाँ', 'कहां', 'किधर');
const PLACE = w('restaurant', 'restaurent', 'resturant', 'restorant', 'dukan', 'dukaan', 'shop', 'hotel', 'dhaba', 'रेस्टोरेंट', 'रेस्टोरेन्ट', 'दुकान', 'होटल', 'ढाबा');
const TELL = w('batao', 'btao', 'bataiye', 'batayein', 'bata do', 'bta do', 'bata', 'bta', 'bhejo', 'bhejiye', 'bhej do', 'do', 'dijiye', 'kya', 'chahiye', 'send', 'बताओ', 'बताइए', 'बता दो', 'भेजो', 'भेजिए', 'दो', 'दीजिए', 'क्या', 'चाहिए');
const TIME = w('time', 'tym', 'samay', 'samai', 'der', 'minute', 'minutes', 'min', 'mins', 'ghante', 'ghanta', 'टाइम', 'समय', 'देर', 'मिनट', 'घंटे');
const HOWMUCH = w('kitna', 'kitni', 'kitne', 'ktna', 'ktni', 'kitana', 'lagega', 'lagegi', 'lgega', 'lgegi', 'कितना', 'कितनी', 'कितने', 'लगेगा', 'लगेगी');
const ARRIVE = w('aayega', 'aayegi', 'ayega', 'ayegi', 'aaega', 'aaegi', 'aega', 'aegi', 'milega', 'milegi', 'pahunchega', 'pahuchega', 'pahunchegi', 'ready', 'taiyar', 'tayyar', 'taiyaar', 'banega',
  'आएगा', 'आएगी', 'आयेगा', 'आयेगी', 'मिलेगा', 'मिलेगी', 'पहुंचेगा', 'पहुंचेगी', 'तैयार', 'बनेगा');
const CANCEL = rx(w('cancel', 'cancle', 'cancl', 'cansel', 'kensal', 'radd', 'रद्द', 'कैंसल', 'केंसल', 'कैन्सल', 'कैंसिल'));
const REMOVE = rx(w('hata', 'hatao', 'hata do', 'hataiye', 'hatana', 'remove', 'nikal do', 'nikalo', 'minus', 'हटा', 'हटाओ', 'हटा दो', 'हटाइए', 'निकाल दो'));

// Order matters: specific asks first, so "restaurant kahan hai" is location (not track) and "order cancel karna hai" is cancel (not menu).
const INTENTS = [
  ['code:SWAD10', rx(w('swad10'))],
  ['cancel', CANCEL],
  ['reorder', rx(w('reorder', 'repeat', 'dobara', 'dubara', 'phir se', 'fir se', 'दोबारा', 'फिर से'))],
  ['points', rx(w('points?', 'loyalty', 'rewards?', `पॉइंट${DV}`, 'इनाम'))],
  ['qr', rx(w('qr', 'q r', 'qr code', 'scanner', 'scaner', 'skanner', 'क्यूआर', 'स्कैनर'))],
  ['payinfo', rx(w('payment', 'paymnt', 'pay', 'upi', 'gpay', 'phonepe', 'paytm', 'cod', 'cash', 'bhugtan', 'bhugtaan', 'पेमेंट', 'भुगतान', 'यूपीआई', 'कैश'),
    `${w('paise', 'paisa', 'pese', 'पैसे', 'पैसा')}.*${w('kaise', 'kese', 'kahan', 'dun', 'du', 'doon', 'de', 'dena', 'bhejun', 'bheju', 'कैसे', 'दूं', 'दूँ', 'दें')}`,
    `${w('kaise', 'kese', 'कैसे')}.*${w('paise', 'paisa', 'पैसे')}`)],
  ['location', rx(w('address', 'addres', 'adress', 'location', 'locaton', 'lokesan', 'map', 'directions?', 'एड्रेस', 'लोकेशन', 'मैप'),
    `${w('pata', 'पता')}\\s*${TELL}`, `${PLACE}.*${WHERE}`, `${WHERE}.*${PLACE}`,
    `${WHERE}\\s*${w('ho', 'हो', 'are you', 'r u')}`, `${w('aap', 'aap log', 'आप', 'आप लोग')}\\s*${WHERE}`)],
  ['track', rx(w('track', 'status', 'staus', 'kahan', 'kaha', 'kahaan', 'kidhar', 'where', 'कहाँ', 'कहां', 'किधर', 'स्टेटस', 'ट्रैक'))],
  ['eta', rx(`${TIME}.*${HOWMUCH}`, `${HOWMUCH}.*${TIME}`, `${w('kab', 'kb', 'कब')}.*${ARRIVE}`, w('eta', 'how long'))],
  ['book', rx(w('book', 'booking', 'table', 'tabel', 'reservation', 'reserve', 'बुक', 'बुकिंग', 'टेबल', 'टेबिल'))],
  ['pref:delivery', rx(w('home delivery', 'delivery', 'delivary', 'dilivery', 'delevery', 'deliver', 'ghar pe', 'ghar par', 'ghar tak', 'होम डिलीवरी', 'डिलीवरी', 'डिलिवरी', 'घर पर', 'घर पे', 'घर तक'))],
  ['pref:pickup', rx(w('pickup', 'pick up', 'pikup', 'takeaway', 'take away', 'parcel', 'khud', 'le jaunga', 'le jayenge', 'lene', 'पिकअप', 'पार्सल', 'खुद', 'लेने', 'ले जाऊंगा'))],
  ['pref:dinein', rx(w('dine in', 'dinein', 'dine', 'wahin', 'baith ke', 'baithkar', 'baith kar', 'वहीं', 'बैठकर', 'बैठ के', 'डाइन इन'))],
  ['hours', rx(w('timing', 'timings', 'timeing', 'khul\\p{L}*', 'khol\\p{L}*', 'open', 'opening', 'close', 'closing', 'closed', 'hours', 'baje', 'band', 'samay', `खुल${DV}`, 'बंद', 'टाइमिंग', 'बजे', 'समय'))],
  ['offers', rx(w('offers?', 'discount', 'deals?', 'coupon', 'code', 'chhoot', 'chhut', 'ऑफ़र', 'ऑफर', 'छूट', 'डिस्काउंट', 'कूपन'))],
  ['talk', rx(w('help', 'talk', 'call', 'baat', 'human', 'manager', 'contact', 'madad', 'sahayata', 'support', 'owner', 'phone', 'बात', 'मदद', 'सहायता', 'कॉल', 'फोन'))],
  ['cart', rx(w('cart', 'kart', 'basket', 'bill', 'total', 'कार्ट', 'बिल', 'टोटल'), `${w('kitna', 'kitne', 'कितने', 'कितना')}\\s*${w('paise', 'paisa', 'rupaye', 'rupees', 'पैसे', 'रुपये')}`)],
  ['checkout', rx(w('checkout', 'check out', 'place order', 'bas', 'bas itna', 'itna hi', 'confirm', 'बस', 'इतना ही', 'कन्फर्म'),
    `${ORDER}\\s*${w('kar do', 'kardo', 'kr do', 'krdo', 'karo', 'kro', 'place', 'pakka', 'kar dijiye', 'kar dena', 'कर दो', 'करो', 'कर दीजिए', 'पक्का')}`)],
  ['menu', rx(w('menu', 'menyu', 'meenu', 'order', 'ordr', 'khana', 'khaana', 'mangwana', 'mangwani', 'mangana', 'mangwao', 'food', 'bhook', 'bhookh', 'bhukh', 'dish', 'dishes', 'kya kya',
    'क्या क्या', 'मेन्यू', 'मेनू', 'खाना', 'ऑर्डर', 'आर्डर', 'मंगवाना', 'मंगाना', 'भूख'))],
  ['thanks', rx(w('thanks', 'thank you', 'thank u', 'thanku', 'thankyou', 'thx', 'shukriya', 'shukria', 'sukriya', 'dhanyavad', 'dhanyawad', 'dhanyavaad', 'dhanyawaad', 'धन्यवाद', 'शुक्रिया'))],
  ['home', rx(w('hi+', 'hello', 'helo', 'hey', 'namaste', 'namaskar', 'start', 'hlo', 'नमस्ते', 'नमस्कार'))],
];

// With AI on, a 'menu' hit that is really a question about dishes ("which dishes are spicy?", "jain food milta hai?") goes to Gemini.
// Show-requests ("menu dikhao", "menu mein kya kya hai") stay plain menu.
const QUESTION = rx(w('kya', 'kyaa', 'kaunsa', 'kaunsi', 'konsa', 'konsi', 'kaun sa', 'kaun si', 'which', 'what', 'whats', 'is', 'are', 'do you', 'does', 'any',
  'spicy', 'teekha', 'tikha', 'teekhi', 'jain', 'sweet', 'meetha', 'mitha', 'veg', 'vegetarian', 'vegan', 'kids', 'children', 'bachchon', 'bacchon', 'bachon',
  'healthy', 'best', 'recommend\\p{L}*', 'special', 'famous', 'kaisa', 'kaisi', 'kaise', 'kese', 'milta', 'milti', 'milega', 'milegi', 'available', 'onion', 'garlic', 'pyaz', 'lahsun',
  'क्या', 'कौनसा', 'कौनसी', 'कौन सा', 'कौन सी', 'तीखा', 'तीखी', 'जैन', 'मीठा', 'वेज', 'शाकाहारी', 'बच्चों', 'हेल्दी', 'बेस्ट', 'स्पेशल', 'कैसा', 'कैसी', 'कैसे', 'मिलता', 'मिलती', 'मिलेगा', 'मिलेगी', 'प्याज', 'लहसुन'));
const SHOW = rx(w('kya kya', 'क्या क्या', 'dikhao', 'dikhaao', 'dikha', 'dikhaiye', 'dikhado', 'show', 'bhejo', 'bhejiye', 'send', 'दिखाओ', 'दिखाइए', 'दिखा दो', 'भेजो', 'भेजिए'));
const menuQuestion = (text) => !SHOW.test(norm(text)) && ((/[?？]\s*$/.test(text) && norm(text).includes(' ')) || QUESTION.test(norm(text)));

function parseKeywords(text) {
  const low = norm(text);
  const items = parseItems(low);
  if (items.length) return REMOVE.test(low) || CANCEL.test(low) ? { items, remove: true } : { items };
  for (const [intent, re] of INTENTS) if (re.test(low)) return { intent };
  return null;
}

async function handleText(s, text) {
  push(s, { from: 'user', text });
  s.lang = detectLang(text) || s.lang; // sticky: neutral messages ("2", "ok", "paneer") keep the current language
  if ((s.awaiting === 'address' || s.awaiting === 'bname') && CANCEL.test(norm(text))) return act(s, 'cancel');
  if (s.awaiting === 'address') {
    s.awaiting = null;
    s.checkout.address = text.slice(0, 200);
    return summary(s);
  }
  if (s.awaiting === 'bname' && s.booking) {
    s.awaiting = null;
    return bookAskConfirm(s, text.slice(0, 60));
  }
  if (s.awaiting === 'complaint') {
    s.awaiting = null;
    const a = s.alerts.find((x) => x.id === s.complaintFor);
    if (a) a.complaint = text;
    return bot(s, t(s.lang, 'complaintThanks'), { buttons: [btn(s, 'talk', 'talk'), homeBtn(s)] });
  }
  // After "talk to restaurant" the next message is copied to the owner inbox and still answered by the bot.
  const forwarded = s.awaiting === 'talk';
  if (forwarded) { s.awaiting = null; addInbox(s, 'message', text); }
  const parsed = parseKeywords(text);
  if (parsed && parsed.remove) return removeItems(s, parsed.items);
  if (parsed && parsed.items && addItems(s, parsed.items)) return;
  const askAI = Boolean(parsed && parsed.intent === 'menu' && ai.enabled() && menuQuestion(text));
  if (parsed && parsed.intent && !askAI) return act(s, parsed.intent);
  const buttons = [btn(s, 'menuOrder', 'menu'), btn(s, 'book', 'book'), btn(s, 'track', 'track')];
  const o = activeOrder(s);
  const reply = ai.enabled() && await ai.chat(text, {
    lang: s.lang,
    history: s.messages.slice(0, -1).filter((m) => (m.from === 'user' || m.from === 'bot') && m.text).slice(-AI_HISTORY),
    cart: lineViews(s.cart),
    order: o ? { no: o.no, mode: o.mode, status: o.status } : null,
  });
  if (!reply && askAI) return act(s, 'menu');
  // Without AI, a forwarded message still gets the fallback + buttons so the customer isn't left with only "sent".
  const fallback = t(s.lang, 'fallback');
  bot(s, reply || (forwarded ? `${t(s.lang, 'forwarded')}\n${fallback}` : fallback), { buttons });
}

/** Public: run one customer input. input = { action, label } or { text }. */
async function handle(s, input) {
  tick(s);
  if (input.text) return handleText(s, input.text);
  if (input.label) push(s, { from: 'user', text: input.label });
  act(s, input.action);
}

// ---------- owner summary + sample day ----------
function summaryStats(s) {
  const orders = s.orders.filter((o) => o.status !== 'awaiting_payment');
  const revenue = orders.reduce((a, o) => a + o.totals.total, 0);
  const qty = new Map();
  for (const o of orders) for (const l of o.lines) qty.set(l.name, (qty.get(l.name) || 0) + l.qty);
  const rated = orders.filter((o) => o.rating);
  return {
    orders: orders.length, revenue, aov: orders.length ? Math.round(revenue / orders.length) : 0,
    top: [...qty].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, q]) => ({ name, qty: q })),
    bookings: s.bookings.length,
    rating: rated.length ? Math.round((rated.reduce((a, o) => a + o.rating, 0) / rated.length) * 10) / 10 : null,
    ratedCount: rated.length,
    sample: orders.some((o) => o.sample) || s.bookings.some((b) => b.sample),
  };
}

function loadSample(s) {
  s.orders = s.orders.filter((o) => !o.sample);
  s.bookings = s.bookings.filter((b) => !b.sample);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const popular = ['special_thali', 'paneer_butter_masala', 'butter_naan', 'dal_makhani', 'tandoori_roti', 'veg_biryani', 'deluxe_thali', 'shahi_paneer', 'lassi', 'gulab_jamun', 'mini_thali', 'kadhai_paneer', 'jeera_rice', 'masala_chai'];
  const modes = ['delivery', 'delivery', 'delivery', 'pickup', 'dinein'];
  const startOfDay = Date.now() - 10 * 3600000;
  for (let i = 0; i < 18; i++) {
    const cart = [];
    const n = 1 + Math.floor(rnd() * 3);
    for (let j = 0; j < n; j++) {
      const id = pick(popular);
      const qty = /roti|naan/.test(id) ? 2 + Math.floor(rnd() * 5) : 1 + Math.floor(rnd() * 2);
      const l = cart.find((x) => x.id === id);
      if (l) l.qty += qty; else cart.push({ id, qty });
    }
    const mode = pick(modes);
    const lines = lineViews(cart);
    const at = startOfDay + i * 30 * 60000;
    s.orders.unshift({
      id: `S${101 + i}`, no: `#S${101 + i}`, sample: true, createdAt: at, lastChangeAt: at, lines, totals: totals(lines, mode, null), mode,
      locality: mode === 'delivery' ? pick(R.localities.slice(0, 5)) : null, address: mode === 'delivery' ? 'Sample address' : null,
      table: mode === 'dinein' ? `Table ${1 + Math.floor(rnd() * 8)}` : null, payment: rnd() < 0.6 ? 'upi' : 'cod', paid: true,
      status: FLOWS[mode][FLOWS[mode].length - 1], history: [], rating: rnd() < 0.6 ? 3 + Math.floor(rnd() * 3) : undefined, rider: R.riders[0],
    });
  }
  s.sampleCustomers = [['Sharma ji', 'XX211', 612], ['Gupta family', 'XX347', 524], ['Verma ji', 'XX468', 315], ['Yadav ji', 'XX590', 188], ['Agarwal family', 'XX634', 96]]
    .map(([name, tail, points], i) => ({ name, phone: `+91 XXXXX ${tail} (demo)`, points, orders: 3 + ((i * 7) % 9), sample: true }));
  const names = ['Sharma ji', 'Gupta family', 'Verma ji', 'Yadav ji', 'Agarwal family'];
  names.forEach((name, i) => s.bookings.unshift({ id: `#S-BK${i + 1}`, sample: true, name, date: fmtDay(Date.now(), 'en'), time: R.timeSlots[i * 2], guests: R.guestOptions[i % 4], status: i < 3 ? 'seated' : 'confirmed', createdAt: startOfDay }));
}

/** Owner view payload (customer messages included so one poll serves both views). */
function view(s, since = 0) {
  return {
    messages: s.messages.filter((m) => m.seq > since),
    seq: s.seq,
    lang: s.lang,
    cart: { lines: lineViews(s.cart), totals: totals(lineViews(s.cart), s.checkout && s.checkout.mode, s.code), code: s.code },
    orders: s.orders.filter((o) => o.status !== 'awaiting_payment'),
    bookings: s.bookings,
    inbox: s.inbox,
    settings: s.settings,
    summary: summaryStats(s),
    alerts: s.alerts,
    points: s.points,
    loyalty: [
      { ...s.customer, points: s.points, orders: s.orders.filter((o) => !o.sample && o.status !== 'awaiting_payment').length },
      ...(s.sampleCustomers || []),
    ],
  };
}

module.exports = { handle, tick, advance, confirmPayment, bookingAction, alertAction, ownerReply, REWARDS, loadSample, view, totals, parseKeywords, detectLang, FLOWS, ITEMS, fmtTime };
