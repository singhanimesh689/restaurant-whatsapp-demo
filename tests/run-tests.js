// Starts the server on a random port and drives the API end to end. Run: npm test
delete process.env.GEMINI_API_KEY; // tests must pass offline, keyword mode only
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../server');
const { parseKeywords, totals } = require('../lib/bot');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => server.close());

const sid = () => `t${Math.random().toString(36).slice(2, 12)}`;
async function post(id, route, body) {
  const res = await fetch(`${base}/api/s/${id}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const chat = async (id, body) => (await post(id, 'chat', body)).body;
const owner = (id, body) => post(id, 'owner', body);
const state = async (id) => (await fetch(`${base}/api/s/${id}`)).json();
const lastBot = (v) => v.messages.filter((m) => m.from === 'bot').at(-1);
const allText = (v) => v.messages.map((m) => m.text).join('\n');

test('health + pages', async () => {
  assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);
  for (const p of ['/', '/owner', '/whatsapp-demo']) {
    const html = await (await fetch(base + p)).text();
    assert.match(html, /DEMO · fictional restaurant/);
    assert.match(html, /No real orders or payments/);
  }
});

test('rejects bad session ids and oversized text', async () => {
  assert.equal((await fetch(`${base}/api/s/bad!id`)).status, 400);
  assert.equal((await post(sid(), 'chat', { text: 'x'.repeat(301) })).status, 400);
  assert.equal((await post(sid(), 'chat', { action: '<script>' })).status, 400);
});

test('greeting shows main options', async () => {
  const v = await chat(sid(), { action: 'home' });
  assert.match(v.messages[0].text, /Swad Sangam/);
  const ids = v.messages.flatMap((m) => [...(m.buttons || []), ...(m.list ? m.list.sections.flatMap((x) => x.rows) : [])].map((b) => b.id));
  for (const id of ['menu', 'book', 'track', 'offers', 'talk', 'points']) assert.ok(ids.includes(id), id);
});

test('full delivery order: menu, cart, checkout, UPI, owner status progression, feedback, reorder', async () => {
  const id = sid();
  await owner(id, { op: 'settings', autoAdvance: false });
  let v = await chat(id, { action: 'menu', label: 'Menu' });
  assert.equal(lastBot(v).list.sections[0].rows.length, 7);
  v = await chat(id, { action: 'cat:main' });
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.id === 'item:paneer_butter_masala' && /190/.test(r.description)));
  v = await chat(id, { action: 'item:paneer_butter_masala' });
  assert.deepEqual(lastBot(v).buttons.map((b) => b.title), ['1', '2', '3']);
  await chat(id, { action: 'qty:paneer_butter_masala:2' });
  v = await chat(id, { action: 'qty:butter_naan:4' });
  assert.equal(v.cart.totals.subtotal, 2 * 190 + 4 * 35); // 520
  assert.equal(v.cart.totals.delivery, 0); // free above 499
  assert.equal(v.cart.totals.packing, 20);
  await chat(id, { action: 'dec:butter_naan' });
  v = await chat(id, { action: 'cart' });
  assert.equal(v.cart.totals.subtotal, 485);
  assert.equal(v.cart.totals.delivery, 30);
  assert.equal(lastBot(v).card.kind, 'cart');

  await chat(id, { action: 'checkout' });
  v = await chat(id, { action: 'mode:delivery' });
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.title === 'Civil Lines'));
  await chat(id, { action: 'loc:Civil Lines' });
  v = await chat(id, { text: 'House 12, near Hanuman Mandir' });
  assert.match(lastBot(v).text, /Ready in 25 min, delivery by \*?\d{1,2}:\d{2} (AM|PM)/);
  assert.equal(lastBot(v).card.totals.total, 485 + 20 + 30);

  v = await chat(id, { action: 'pay:upi' });
  const pay = lastBot(v).pay;
  assert.equal(pay.amount, 535);
  assert.equal(pay.upi, 'swadsangam@demo');
  assert.equal((await state(id)).orders.length, 0, 'unpaid order hidden from owner');
  const paid = await post(id, 'pay', { orderId: pay.orderId });
  assert.equal(paid.status, 200);
  const receipt = lastBot(paid.body);
  assert.equal(receipt.card.kind, 'receipt');
  assert.match(receipt.card.no, /^#SS1024$/);
  assert.match(receipt.card.points, /You earned 53 points · total 53 points/); // floor(535 / 10)
  assert.equal((await post(id, 'pay', { orderId: pay.orderId })).status, 409, 'no double payment');

  v = await state(id);
  const order = v.orders[0];
  assert.equal(order.status, 'placed');
  assert.equal(order.paid, true);
  assert.equal(order.locality, 'Civil Lines');
  assert.equal(v.cart.lines.length, 0);

  for (const next of ['accepted', 'preparing', 'out_for_delivery', 'delivered']) {
    const r = await owner(id, { op: 'advance', orderId: order.id, to: next });
    assert.equal(r.status, 200, next);
    assert.equal(r.body.orders[0].status, next);
  }
  assert.equal((await owner(id, { op: 'advance', orderId: order.id })).status, 409, 'no step after delivered');
  v = await state(id);
  const text = allText(v);
  assert.match(text, /accepted/);
  assert.match(text, /Ravi \(rider\)/);
  assert.match(text, /Delivered/);
  assert.equal(v.messages.filter((m) => m.status === 'accepted').length, 1, 'status not duplicated');
  const rateMsg = lastBot(v);
  assert.match(rateMsg.text, /Rate your meal/);
  assert.equal(rateMsg.list.sections[0].rows.length, 5);

  v = await chat(id, { action: `rate:${order.id}:5`, label: '⭐⭐⭐⭐⭐' });
  assert.match(lastBot(v).text, /Thank you/);
  const review = lastBot(v).buttons.find((b) => b.id === 'review');
  assert.equal(review.url, '/demo-review', '4-5 stars get the Google review CTA (demo page, never a real business)');
  assert.equal(v.alerts.length, 0);
  assert.equal(v.summary.rating, 5);
  assert.equal(v.summary.orders, 1);
  assert.equal(v.summary.revenue, 535);

  v = await chat(id, { action: 'reorder' });
  assert.deepEqual(v.cart.lines.map((l) => [l.id, l.qty]), [['paneer_butter_masala', 2], ['butter_naan', 3]]);
  v = await chat(id, { text: 'track my order' });
  assert.match(lastBot(v).text, /SS1024[\s\S]*Delivered/);
});

test('auto-advance moves orders on its own (time simulated)', async () => {
  const id = sid();
  await chat(id, { action: 'qty:special_thali:1' });
  await chat(id, { action: 'checkout' });
  await chat(id, { action: 'mode:pickup' });
  await chat(id, { action: 'pay:cod' });
  const s = require('../lib/store').get(id);
  const bot = require('../lib/bot');
  bot.tick(s, Date.now() + 9000);
  assert.equal(s.orders[0].status, 'accepted');
  bot.tick(s, Date.now() + 1000); // too soon for the next step
  assert.equal(s.orders[0].status, 'accepted');
  // Owner tap pushes immediately; the auto timer restarts from that tap.
  assert.equal((await owner(id, { op: 'advance', orderId: s.orders[0].id })).body.orders[0].status, 'preparing');
  bot.tick(s, Date.now() + 21000);
  assert.equal(s.orders[0].status, 'ready');
  bot.tick(s, Date.now() + 45000);
  assert.equal(s.orders[0].status, 'picked_up');
  assert.equal(s.orders[0].paid, true);
  assert.equal(s.messages.filter((m) => m.status === 'ready').length, 1);
});

test('table booking with reminder + owner confirm/seat', async () => {
  const id = sid();
  let v = await chat(id, { text: 'table book karna hai' });
  assert.match(lastBot(v).text, /Book a table/);
  v = await chat(id, { action: 'bdate:1' });
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.title === '12:30 PM'));
  await chat(id, { action: 'btime:8:00 PM' });
  await chat(id, { action: 'bguests:3-4' });
  v = await chat(id, { text: 'Rahul' });
  assert.match(lastBot(v).text, /Rahul/);
  v = await chat(id, { action: 'bconfirm' });
  assert.match(lastBot(v).text, /Table booked!.*#BK101/);
  assert.equal(v.bookings[0].name, 'Rahul');
  const s = require('../lib/store').get(id);
  require('../lib/bot').tick(s, Date.now() + 16000);
  v = await state(id);
  assert.match(lastBot(v).text, /Reminder — normally sent 1 hour before/);
  assert.equal((await owner(id, { op: 'booking', bookingId: '#BK101', action: 'confirm' })).body.bookings[0].status, 'confirmed');
  v = (await owner(id, { op: 'booking', bookingId: '#BK101', action: 'seat' })).body;
  assert.equal(v.bookings[0].status, 'seated');
  assert.equal(v.summary.bookings, 1);
});

test('offers + SWAD10 code applies in cart', async () => {
  const id = sid();
  let v = await chat(id, { action: 'offers' });
  assert.match(lastBot(v).text, /SWAD10/);
  await chat(id, { action: 'qty:deluxe_thali:2' }); // 498
  v = await chat(id, { action: 'code:SWAD10' });
  assert.equal(v.cart.totals.discount, 50);
  assert.equal(v.cart.totals.total, 498 - 50 + 20 + 30);
});

test('talk to restaurant reaches owner inbox; owner quick reply appears in chat', async () => {
  const id = sid();
  await chat(id, { action: 'talk' });
  let v = await chat(id, { text: 'Kya aaj paneer fresh hai?' });
  assert.ok(v.inbox.some((m) => m.kind === 'message' && /paneer fresh/.test(m.text)));
  v = (await owner(id, { op: 'reply', text: 'Ji haan, bilkul fresh 🙏' })).body;
  const m = lastBot(v);
  assert.equal(m.text, 'Ji haan, bilkul fresh 🙏');
  assert.ok(m.agent && m.push);
});

test('Hindi language', async () => {
  const id = sid();
  let v = await chat(id, { action: 'lang:hi' });
  assert.equal(v.lang, 'hi');
  assert.match(allText(v), /नमस्ते/);
  v = await chat(id, { action: 'menu' });
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.title === 'मेन कोर्स'));
  v = await chat(id, { text: 'do butter naan' });
  assert.match(lastBot(v).text, /कार्ट में जोड़ दिया/);
  assert.equal(v.cart.lines[0].qty, 2);
});

test('keyword free text (English + Hinglish + Hindi)', async () => {
  assert.deepEqual(parseKeywords('2 butter naan'), { items: [{ id: 'butter_naan', qty: 2 }] });
  assert.deepEqual(parseKeywords('ek paneer tikka aur teen roti'), { items: [{ id: 'paneer_tikka', qty: 1 }, { id: 'tandoori_roti', qty: 3 }] });
  assert.deepEqual(parseKeywords('दो लस्सी'), { items: [{ id: 'lassi', qty: 2 }] });
  assert.equal(parseKeywords('order kahan hai').intent, 'track');
  assert.equal(parseKeywords('khana mangwana hai').intent, 'menu');
  assert.equal(parseKeywords('namaste').intent, 'home');
  assert.equal(parseKeywords('any offer?').intent, 'offers');
  assert.equal(parseKeywords('reservation for 4').intent, 'book');
  assert.equal(parseKeywords('qwerty'), null);
  const id = sid();
  let v = await chat(id, { text: '2 butter naan and 1 dal makhani' });
  assert.deepEqual(v.cart.lines.map((l) => [l.id, l.qty]), [['butter_naan', 2], ['dal_makhani', 1]]);
  v = await chat(id, { text: 'blah blah' });
  assert.match(lastBot(v).text, /didn't get that/);
});

test('totals: dine-in has no packing/delivery', () => {
  const t = totals([{ price: 100, qty: 2 }], 'dinein', null);
  assert.deepEqual([t.packing, t.delivery, t.total], [0, 0, 200]);
});

test('sample day + reset', async () => {
  const id = sid();
  let v = (await owner(id, { op: 'sample' })).body;
  assert.ok(v.summary.sample);
  assert.equal(v.summary.orders, 18);
  assert.equal(v.summary.top.length, 3);
  assert.ok(v.summary.rating >= 3);
  v = (await owner(id, { op: 'reset' })).body;
  assert.equal(v.orders.length, 0);
  assert.equal(v.messages.length, 0);
});

test('demo review page is a clearly labelled placeholder', async () => {
  const html = await (await fetch(`${base}/demo-review`)).text();
  assert.match(html, /Demo — in a real setup this opens the restaurant's own Google review page/);
  assert.doesNotMatch(html, /google\.com|g\.page|maps\.app/i);
});

// Helper: pickup order paid by cash, walked to the final status by the owner.
async function deliveredOrder(id, item = 'special_thali', qty = 1) {
  await owner(id, { op: 'settings', autoAdvance: false });
  await chat(id, { action: `qty:${item}:${qty}` });
  await chat(id, { action: 'checkout' });
  let v = await chat(id, { action: 'mode:pickup' });
  if (lastBot(v).buttons.some((b) => b.id === 'redeem:none')) await chat(id, { action: 'redeem:none' });
  v = await chat(id, { action: 'pay:cod' });
  const o = v.orders.at(-1);
  for (let i = 0; i < 4; i++) await owner(id, { op: 'advance', orderId: o.id });
  return o;
}

test('low rating: apology, complaint captured, owner alert with called/resolved', async () => {
  const id = sid();
  const o = await deliveredOrder(id);
  let v = await chat(id, { action: `rate:${o.id}:2`, label: '⭐⭐' });
  assert.match(lastBot(v).text, /really sorry.*What went wrong/s);
  assert.ok(!lastBot(v).buttons, 'no review CTA for unhappy customers');
  assert.equal(v.alerts.length, 1);
  assert.deepEqual([v.alerts[0].rating, v.alerts[0].no, v.alerts[0].status], [2, o.no, 'open']);
  v = await chat(id, { text: 'Roti thandi thi aur dal mein namak zyada tha' });
  assert.match(lastBot(v).text, /owner has been alerted/);
  assert.equal(v.alerts[0].complaint, 'Roti thandi thi aur dal mein namak zyada tha');
  const aid = v.alerts[0].id;
  assert.equal((await owner(id, { op: 'alert', alertId: aid, action: 'called' })).body.alerts[0].called, true);
  assert.equal((await owner(id, { op: 'alert', alertId: aid, action: 'resolved' })).body.alerts[0].status, 'resolved');
  assert.equal((await owner(id, { op: 'alert', alertId: aid, action: 'called' })).status, 409);
});

test('low rating in Hindi', async () => {
  const id = sid();
  await chat(id, { action: 'lang:hi' });
  const o = await deliveredOrder(id);
  const v = await chat(id, { action: `rate:${o.id}:1` });
  assert.match(lastBot(v).text, /माफ़ कीजिए/);
  const id2 = sid();
  await chat(id2, { action: 'lang:hi' });
  const o2 = await deliveredOrder(id2);
  const v2 = await chat(id2, { action: `rate:${o2.id}:5` });
  assert.equal(lastBot(v2).buttons[0].title, 'Google पर रिव्यू दें');
});

test('loyalty: earn, My points, redeem dessert and ₹100 off at checkout, owner loyalty list', async () => {
  const id = sid();
  let v = await chat(id, { action: 'points' });
  assert.match(lastBot(v).text, /loyalty points: 0[\s\S]*200 points = free dessert[\s\S]*500 points = ₹100 off/);
  assert.equal(parseKeywords('mere points kitne hain').intent, 'points');

  require('../lib/store').get(id).points = 520; // as if after several orders
  await chat(id, { action: 'qty:deluxe_thali:2' }); // subtotal 498
  await chat(id, { action: 'checkout' });
  v = await chat(id, { action: 'mode:pickup' });
  assert.deepEqual(lastBot(v).buttons.map((b) => b.id), ['redeem:dessert', 'redeem:off100', 'redeem:none']);
  v = await chat(id, { action: 'redeem:off100' });
  const bill = lastBot(v).card;
  assert.equal(bill.totals.pointsOff, 100);
  assert.equal(bill.totals.total, 498 - 100 + 20);
  v = await chat(id, { action: 'pay:cod' });
  const r = lastBot(v).card;
  assert.equal(r.totals.total, 418);
  assert.equal(v.points, 520 - 500 + 41);
  assert.match(r.points, /earned 41 points · total 61 points · 500 points redeemed/);
  assert.equal(v.loyalty[0].points, 61);
  assert.match(v.loyalty[0].phone, /XXXXX/);

  require('../lib/store').get(id).points = 250;
  await chat(id, { action: 'qty:dal_makhani:1' });
  await chat(id, { action: 'checkout' });
  v = await chat(id, { action: 'mode:pickup' });
  assert.deepEqual(lastBot(v).buttons.map((b) => b.id), ['redeem:dessert', 'redeem:none'], 'no ₹100 option under 500 points');
  v = await chat(id, { action: 'redeem:dessert' });
  const dessert = lastBot(v).card.lines.find((l) => l.reward);
  assert.deepEqual([dessert.id, dessert.price], ['gulab_jamun', 0]);
  assert.equal(lastBot(v).card.totals.total, 160 + 20);
  v = await chat(id, { action: 'pay:upi' });
  v = (await post(id, 'pay', { orderId: lastBot(v).pay.orderId })).body;
  assert.equal(v.points, 250 - 200 + 18);
  v = await chat(id, { action: 'reorder' });
  assert.deepEqual(v.cart.lines.map((l) => l.id), ['dal_makhani'], 'reward line is not reordered');

  v = (await owner(id, { op: 'sample' })).body;
  assert.ok(v.loyalty.length > 1 && v.loyalty.slice(1).every((c) => c.sample && c.points > 0 && /XXXXX/.test(c.phone)));
});

test('no real API key is written to any file in the project', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' || e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(root)) {
    const txt = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(txt, /AIza[0-9A-Za-z_-]{30,}/, f);
    assert.doesNotMatch(txt, /^GEMINI_API_KEY=.+$/m, f);
  }
});
