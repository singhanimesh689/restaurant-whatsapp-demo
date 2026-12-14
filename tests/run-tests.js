// Starts the server on a random port and drives the API end to end. Run: npm test
delete process.env.GEMINI_API_KEY; // tests must pass offline, keyword mode only
process.env.ACTION_RATE_MAX = '100000'; // the suite sends far more than 120 actions/min from one IP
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
const chat = async (id, body) => { const r = await post(id, 'chat', body); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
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
  let v = await chat(id, { text: 'table book karna hai' }); // Hinglish in → Hinglish replies from here on
  assert.match(lastBot(v).text, /Table booking\*\nKis din/);
  assert.equal(v.lang, 'hinglish');
  v = await chat(id, { action: 'bdate:1' });
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.title === '12:30 PM'));
  await chat(id, { action: 'btime:8:00 PM' });
  await chat(id, { action: 'bguests:3-4' });
  v = await chat(id, { text: 'Rahul' });
  assert.match(lastBot(v).text, /Rahul/);
  v = await chat(id, { action: 'bconfirm' });
  assert.match(lastBot(v).text, /Table book ho gayi!.*#BK101/);
  assert.equal(v.bookings[0].name, 'Rahul');
  const s = require('../lib/store').get(id);
  require('../lib/bot').tick(s, Date.now() + 16000);
  v = await state(id);
  assert.match(lastBot(v).text, /Reminder — aam taur par 1 ghanta pehle/);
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
  assert.match(lastBot(v).text, /Malik ko khabar kar di gayi hai/); // complaint was typed in Hinglish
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

// ---------- Hindi / Hinglish / Devanagari ----------
const { S } = require('../lib/i18n');
const { detectLang } = require('../lib/bot');
const botMsgs = (v) => v.messages.filter((m) => m.from === 'bot');
const btnIds = (m) => (m.buttons || []).map((b) => b.id);

test('language detection: English / Hinglish / Devanagari / neutral', () => {
  for (const m of ['aaj ka menu dikhao', 'kitna bill hua', 'mujhe 2 naan chahiye', 'payment kaise karu', 'delivery chahiye', 'shukriya']) assert.equal(detectLang(m), 'hinglish', m);
  for (const m of ['मेनू दिखाओ', 'कितना समय लगेगा', '2 पनीर बटर मसाला', 'पता बताओ']) assert.equal(detectLang(m), 'hi', m);
  for (const m of ['show me the menu', 'where is my order', 'I want 2 butter naan', 'track my order']) assert.equal(detectLang(m), 'en', m);
  for (const m of ['2', 'ok', 'paneer', '2 butter naan', 'do naan', 'checkout', 'Rahul']) assert.equal(detectLang(m), null, m);
  for (const m of ['do plate paneer tikka', 'teen plate dal']) assert.equal(detectLang(m), 'hinglish', m); // Hindi number + "plate"
  assert.equal(detectLang('2 plates of rice please'), 'en');
});

test('every hi string key exists in hinglish (and en), with the same {placeholders}', () => {
  const vars = (x) => (x.match(/\{\w+\}/g) || []).sort().join();
  for (const k of Object.keys(S.hi)) {
    assert.ok(k in S.hinglish, `hinglish missing ${k}`);
    assert.ok(k in S.en, `en missing ${k}`);
    assert.equal(vars(S.hinglish[k]), vars(S.hi[k]), k);
  }
  for (const k of Object.keys(S.en)) assert.ok(k in S.hi && k in S.hinglish, `missing ${k}`);
});

test('every intent in Hinglish and Devanagari (2+ phrasings each)', () => {
  const cases = {
    menu: ['aaj ka menu dikhao', 'kya kya hai', 'mujhe khana mangwana hai', 'order karna hai', 'menuuu', 'मेनू दिखाओ', 'ऑर्डर करना है', 'खाना मंगवाना है'],
    cart: ['mera cart dikhao', 'kitna bill hua', 'total kitna hua', 'कार्ट दिखाओ', 'कितना बिल हुआ'],
    checkout: ['order kar do', 'order confirm karo', 'bas itna hi', 'checkout', 'ऑर्डर कर दो', 'बस इतना ही'],
    payinfo: ['payment kaise karu', 'upi se pay karunga', 'paise kaise dun', 'bill pay karna hai', 'cash on delivery', 'पेमेंट कैसे करूँ', 'पैसे कैसे दूँ', 'यूपीआई से भुगतान'],
    qr: ['QR bhejo', 'qr code', 'scanner bhejo', 'क्यूआर भेजो', 'स्कैनर भेजो'],
    track: ['mera order kahan hai', 'where is my order', 'order ka status', 'मेरा ऑर्डर कहाँ है', 'ऑर्डर का स्टेटस'],
    eta: ['kitna time lagega', 'kitni der lagegi', 'kab tak aayega', 'कितना समय लगेगा', 'कितनी देर लगेगी', 'खाना कब तक आएगा'],
    'pref:delivery': ['delivery chahiye', 'home delivery hogi kya', 'होम डिलीवरी चाहिए', 'घर पर डिलीवरी होगी?'],
    'pref:pickup': ['pickup karunga', 'khud lene aaunga', 'मैं खुद लेने आऊँगा', 'पिकअप करूँगा'],
    'pref:dinein': ['dine in karenge', 'wahin baith ke khayenge', 'बैठकर खाएँगे', 'डाइन इन'],
    book: ['table book karni hai', 'kal raat ke liye table chahiye', 'टेबल बुक करनी है', 'कल के लिए टेबल चाहिए'],
    hours: ['kitne baje khulta hai', 'timing kya hai', 'kab tak khula hai', 'दुकान कब खुलती है', 'कितने बजे बंद होता है'],
    location: ['restaurant kahan hai', 'address batao', 'location bhejo', 'kahan ho aap', 'aap log kahan ho', 'where are you', 'पता बताओ', 'रेस्टोरेंट कहाँ है', 'आप कहाँ हो'],
    cancel: ['order cancel karna hai', 'cancel kar do', 'ऑर्डर कैंसल करो', 'ऑर्डर रद्द करो'],
    offers: ['koi offer hai kya', 'discount milega?', 'कोई ऑफ़र है?', 'छूट मिलेगी क्या'],
    points: ['mere points kitne hain', 'loyalty points dikhao', 'मेरे पॉइंट्स दिखाओ', 'इनाम कितना है'],
    talk: ['madad chahiye', 'baat karni hai', 'help', 'मदद चाहिए', 'रेस्टोरेंट से बात करनी है'],
    thanks: ['shukriya', 'dhanyavaad', 'thanks', 'धन्यवाद', 'शुक्रिया'],
    home: ['namaste', 'hello ji', 'नमस्ते', 'नमस्कार जी'],
  };
  for (const [intent, msgs] of Object.entries(cases)) for (const m of msgs) assert.equal((parseKeywords(m) || {}).intent, intent, m);
});

test('quantities in Hinglish and Devanagari (number words, "plate", trailing qty)', () => {
  const q = (m) => parseKeywords(m).items.map((x) => [x.id, x.qty]);
  assert.deepEqual(q('do naan'), [['butter_naan', 2]]);
  assert.deepEqual(q('teen roti add kar do'), [['tandoori_roti', 3]]);
  assert.deepEqual(q('2 paneer butter masala'), [['paneer_butter_masala', 2]]);
  assert.deepEqual(q('paneer butter masala 2 plate'), [['paneer_butter_masala', 2]]);
  assert.deepEqual(q('2 plate dal'), [['dal_tadka', 2]]);
  assert.deepEqual(q('paanch lassi aur das roti'), [['lassi', 5], ['tandoori_roti', 10]]);
  assert.deepEqual(q('dal makhani 2 aur naan 3'), [['dal_makhani', 2], ['butter_naan', 3]]);
  assert.deepEqual(q('2 पनीर बटर मसाला'), [['paneer_butter_masala', 2]]);
  assert.deepEqual(q('एक दाल तड़का'), [['dal_tadka', 1]]);
  assert.deepEqual(q('तीन रोटी और दो लस्सी'), [['tandoori_roti', 3], ['lassi', 2]]);
  assert.deepEqual(q('पाँच नान'), [['butter_naan', 5]]);
  assert.deepEqual(q('सात रोटी'), [['tandoori_roti', 7]]);
  assert.deepEqual(q('कढ़ाई पनीर'), [['kadhai_paneer', 1]]); // nukta variant
  assert.equal(parseKeywords('naan hata do').remove, true);
});

test('language is sticky, explicit English flips back, toggle button still works', async () => {
  const id = sid();
  let v = await chat(id, { text: 'menu dikhao' });
  assert.equal(v.lang, 'hinglish');
  assert.match(lastBot(v).text, /Hamara menu/);
  for (const m of ['2', 'ok', 'paneer']) assert.equal((await chat(id, { text: m })).lang, 'hinglish', m);
  v = await chat(id, { text: '2 butter naan' });
  assert.match(lastBot(v).text, /2 × Butter Naan cart mein daal diya/);
  assert.equal(v.cart.lines[0].name, 'Butter Naan'); // Roman item names in Hinglish
  v = await chat(id, { text: 'show me the menu' });
  assert.equal(v.lang, 'en');
  assert.match(lastBot(v).text, /Our menu/);
  v = await chat(id, { text: 'कार्ट दिखाओ' });
  assert.equal(v.lang, 'hi');
  assert.match(lastBot(v).text, /आपका कार्ट/);
  v = await chat(id, { action: 'lang:en' });
  assert.equal(v.lang, 'en');
  assert.match(allText(v), /Language set to English/);
  v = await chat(id, { action: 'lang:hi' });
  assert.equal(v.lang, 'hi');
  assert.match(lastBot(v).text, /भाषा|और विकल्प/);
  v = await chat(id, { action: 'lang:hinglish' });
  assert.equal(v.lang, 'hinglish');
  assert.match(allText(v), /Bhasha Hinglish/);
});

test('fallback in Hinglish and Hindi, with menu/book/track buttons', async () => {
  let v = await chat(sid(), { text: 'yeh kya cheez hai bhai' });
  assert.equal(lastBot(v).text, S.hinglish.fallback);
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'book', 'track']);
  assert.deepEqual(lastBot(v).buttons.map((b) => b.title), [S.hinglish.menuOrder, S.hinglish.book, S.hinglish.track]);
  v = await chat(sid(), { text: 'यह क्या चीज़ है' });
  assert.equal(lastBot(v).text, S.hi.fallback);
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'book', 'track']);
  assert.equal(lastBot(v).buttons[0].title, S.hi.menuOrder);
});

// Every text a customer sees in a message: body, buttons, list rows, card strings.
const shown = (m) => [m.text, ...(m.buttons || []).map((b) => b.title), ...(m.list ? [m.list.button, ...m.list.sections.flatMap((x) => [x.title, ...x.rows.map((r) => r.title)])] : []),
  ...(m.card ? [m.card.payment, m.card.points, m.card.note].filter(Boolean) : [])];
const KEYS = new Set(Object.keys(S.en));
const assertNoRawKeys = (msgs) => { for (const m of msgs) for (const x of shown(m)) { assert.doesNotMatch(x, /\{\w+\}/, x); assert.ok(!KEYS.has(x) || x === 'home', `raw key: ${x}`); } };

async function mainFlow(id, msgs) {
  await owner(id, { op: 'settings', autoAdvance: false });
  let v;
  for (const m of msgs) {
    v = m.action ? await chat(id, m) : m.pay ? (await post(id, 'pay', { orderId: lastBot(v).pay.orderId })).body : await chat(id, { text: m });
  }
  return botMsgs(await state(id));
}

test('Hinglish main flow (menu, add, cart, checkout, payment, QR, status, ETA): no raw keys, no English leakage', async () => {
  const msgs = await mainFlow(sid(), ['aaj ka menu dikhao', '2 paneer butter masala', 'mera cart dikhao', 'order kar do', 'pickup karunga', 'payment kaise karu',
    { action: 'pay:upi' }, 'QR bhejo', { pay: true }, 'mera order kahan hai', 'kitna time lagega']);
  assertNoRawKeys(msgs);
  const enValues = new Set(Object.values(S.en).filter((x) => !Object.values(S.hinglish).includes(x)));
  for (const m of msgs) for (const x of shown(m)) {
    assert.ok(!enValues.has(x), `English string in Hinglish reply: ${x}`);
    assert.doesNotMatch(x, /Your |Added |How would|Ready in|Order summary|Order confirmed|Status:|Please |Sorry|Tap |didn't|You earned/, x);
  }
  const texts = msgs.map((m) => m.text).join('\n');
  for (const re of [/Hamara menu/, /2 × Paneer Butter Masala cart mein daal diya/, /Aapka cart/, /Order kaise lena chahenge/, /Order ka hisaab/, /UPI \(swadsangam@demo\) se ya cash mein/,
    /QR photo nahi hai[\s\S]*UPI se \*₹/, /Order pakka ho gaya!/, /Order \*#SS1024\* · Pickup\nAbhi: \*Order ho gaya\*/]) assert.match(texts, re);
  assert.equal(msgs.at(-1).text, msgs.at(-2).text, 'ETA with an active order = live order status + ETA');
  assert.ok(msgs.find((m) => /QR photo/.test(m.text)).pay, 'QR request re-opens the simulated UPI pay sheet');
});

test('Devanagari main flow: no raw keys, no English words except UPI/QR/GST/time', async () => {
  const msgs = await mainFlow(sid(), ['मेनू दिखाओ', '2 पनीर बटर मसाला', 'कार्ट दिखाओ', 'ऑर्डर कर दो', 'मैं खुद लेने आऊँगा', 'पेमेंट कैसे करूँ',
    { action: 'pay:upi' }, 'क्यूआर भेजो', { pay: true }, 'मेरा ऑर्डर कहाँ है', 'कितना समय लगेगा']);
  assertNoRawKeys(msgs);
  for (const m of msgs) for (const x of shown(m)) {
    assert.doesNotMatch(x.replace(/UPI|ID|QR|GST|[AP]M|#?SS\d+|[\w.]+@demo/g, ''), /[A-Za-z]{2,}/, x);
  }
  const texts = msgs.map((m) => m.text).join('\n');
  for (const re of [/हमारा मेन्यू/, /2 × पनीर बटर मसाला कार्ट में जोड़ दिया/, /आपका कार्ट/, /ऑर्डर कैसे लेंगे/, /ऑर्डर सारांश/, /QR इमेज नहीं है/, /ऑर्डर कन्फ़र्म!/, /ऑर्डर \*#SS1024\* · पिकअप/]) assert.match(texts, re);
});

test('new intents end to end: ETA, hours, location, delivery/pickup preference, remove, cancel, thanks', async () => {
  const id = sid();
  await owner(id, { op: 'settings', autoAdvance: false });
  let v = await chat(id, { text: 'kitna time lagega' });
  assert.match(lastBot(v).text, /25 min mein taiyaar[\s\S]*45 min/);
  v = await chat(id, { text: 'kitne baje khulta hai' });
  assert.match(lastBot(v).text, /11 AM – 11 PM/);
  v = await chat(id, { text: 'restaurant kahan hai' });
  assert.match(lastBot(v).text, /fictional.*GT Road, Etah/);
  v = await chat(id, { text: 'पता बताओ' });
  assert.match(lastBot(v).text, /काल्पनिक.*एटा/);
  v = await chat(id, { text: 'delivery chahiye' });
  assert.match(lastBot(v).text, /delivery karte hain/);
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'offers']);
  await chat(id, { text: '2 naan aur ek dal makhani' });
  v = await chat(id, { text: 'naan hata do' });
  assert.match(allText(v), /Cart se hata diya: Butter Naan/);
  assert.deepEqual(v.cart.lines.map((l) => l.id), ['dal_makhani']);
  v = await chat(id, { text: 'home delivery chahiye' }); // cart has food → straight into delivery checkout
  assert.ok(lastBot(v).list.sections[0].rows.some((r) => r.id === 'loc:Civil Lines'));
  v = await chat(id, { text: 'cancel kar do' });
  assert.match(lastBot(v).text, /cancel kar diya/);
  assert.equal(v.cart.lines.length, 0);
  v = await chat(id, { text: 'cancel kar do' });
  assert.equal(lastBot(v).text, S.hinglish.cancelNothing);
  await chat(id, { action: 'qty:special_thali:1' });
  await chat(id, { text: 'pickup karunga' });
  v = await chat(id, { action: 'pay:cod' });
  const o = v.orders.at(-1);
  v = await chat(id, { text: 'order cancel karna hai' });
  assert.match(lastBot(v).text, /abhi kitchen ne accept nahi kiya/);
  assert.ok(v.inbox.some((m) => m.kind === 'request' && m.text.includes(o.no)));
  await owner(id, { op: 'advance', orderId: o.id });
  v = await chat(id, { text: 'ऑर्डर कैंसल करो' });
  assert.match(lastBot(v).text, /स्वीकार.*रेस्टोरेंट से बात करें/s);
  assert.deepEqual(btnIds(lastBot(v)), ['talk', 'track']);
  v = await chat(id, { text: 'धन्यवाद' });
  assert.equal(lastBot(v).text, S.hi.thanksReply);
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'track', 'home']);
  await chat(id, { text: 'टेबल बुक करनी है' });
  v = await chat(id, { text: 'बुकिंग कैंसल करो' });
  assert.equal(lastBot(v).text, S.hi.bookCancelled);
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

// ---------- Gemini chat fallback (fake client, no network) ----------
const ai = require('../lib/ai');
function fakeAI(reply) {
  const calls = [];
  ai.setClient({ models: { generateContent: async (req) => { calls.push(req); if (reply instanceof Error) throw reply; return { text: reply }; } } });
  return calls;
}

test('AI: unmatched text gets the Gemini reply; keywords never call AI', async (t) => {
  t.after(() => ai.setClient(null));
  const calls = fakeAI('Ji, hum pure veg hain 🌿 "Menu" likhiye.');
  const id = sid();
  await chat(id, { text: 'menu' });
  await chat(id, { text: '2 paneer butter masala' });
  assert.equal(calls.length, 0);
  const v = await chat(id, { text: 'jain wala milta hai kya bhai' });
  assert.equal(calls.length, 1);
  assert.equal(lastBot(v).text, 'Ji, hum pure veg hain 🌿 "Menu" likhiye.');
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'book', 'track']);
  const req = calls[0];
  assert.match(req.config.systemInstruction, /Paneer Butter Masala \/ पनीर बटर मसाला: ₹190/);
  assert.match(req.config.systemInstruction, /DEMO/);
  assert.ok(req.config.abortSignal);
  assert.match(req.contents, /Hinglish/);
  assert.match(req.contents, /2 × Paneer Butter Masala/); // cart context
  assert.match(req.contents, /Customer: 2 paneer butter masala/); // history
  assert.match(req.contents, /jain wala/);
});

test('AI: history keeps the last ~6 turns of this session only', async (t) => {
  t.after(() => ai.setClient(null));
  const calls = fakeAI('ok');
  const id = sid();
  for (let i = 1; i <= 8; i++) await chat(id, { text: `random question ${i} zzq` });
  const last = calls.at(-1).contents;
  assert.match(last, /Customer: random question 7 zzq/);
  assert.match(last, /Assistant: ok/);
  assert.doesNotMatch(last, /random question 1 zzq/);
  assert.equal((last.match(/^(Customer|Assistant):/gm) || []).length, 12);
  await chat(sid(), { text: 'another zzq' });
  assert.match(calls.at(-1).contents, /\(none\)/);
});

test('AI: null, empty or throwing client falls back to the keyword reply', async (t) => {
  t.after(() => ai.setClient(null));
  for (const r of ['', '   ', null, new Error('boom')]) {
    fakeAI(r);
    const v = await chat(sid(), { text: 'yeh kya cheez hai bhai' });
    assert.equal(lastBot(v).text, S.hinglish.fallback);
  }
  ai.setClient(null);
  assert.equal(ai.enabled(), false); // no key in tests
  const v = await chat(sid(), { text: 'what is this thing' });
  assert.equal(lastBot(v).text, S.en.fallback);
});

const MENU_QUESTIONS = ['kya aapke yahan jain food milta hai?', 'spicy kya hai menu mein', 'which dishes are spicy?', 'aapka khana kaisa banta hai bhai?',
  'बच्चों के लिए कौनसा खाना अच्छा है', 'menu mein meetha kya hai'];
const MENU_REQUESTS = ['menu', 'menu dikhao', 'मेनू दिखाओ', 'order karna hai', 'khana mangwana hai', 'menu mein kya kya hai', 'menu?', 'show me the menu please'];

test('AI on: questions about dishes go to Gemini; plain menu/order requests do not', async (t) => {
  t.after(() => ai.setClient(null));
  const calls = fakeAI('Jain options ke liye restaurant se baat karein 🙏');
  for (const q of MENU_QUESTIONS) {
    const v = await chat(sid(), { text: q });
    assert.equal(lastBot(v).text, 'Jain options ke liye restaurant se baat karein 🙏', q);
  }
  assert.equal(calls.length, MENU_QUESTIONS.length);
  for (const q of MENU_REQUESTS) assert.ok(lastBot(await chat(sid(), { text: q })).list, q);
  const v = await chat(sid(), { text: '2 paneer butter masala' });
  assert.equal(v.cart.lines[0].qty, 2);
  assert.equal(calls.length, MENU_QUESTIONS.length);
});

test('menu questions show the menu when AI returns null or is off', async (t) => {
  t.after(() => ai.setClient(null));
  for (const r of [null, new Error('boom'), 'off']) {
    if (r === 'off') ai.setClient(null); else fakeAI(r);
    for (const q of MENU_QUESTIONS) assert.ok(lastBot(await chat(sid(), { text: q })).list, `${q} / ${r}`);
  }
});

test('talk mode: next message is answered by the bot and copied to the owner inbox', async (t) => {
  t.after(() => ai.setClient(null));
  const id = sid();
  await chat(id, { text: 'madad chahiye' });
  let v = await chat(id, { text: 'menu' });
  assert.ok(lastBot(v).list, 'menu shown');
  assert.ok(v.inbox.some((m) => m.kind === 'request'));
  assert.ok(v.inbox.some((m) => m.kind === 'message' && m.text === 'menu'));
  fakeAI('Restaurant ko bata diya hai 🙏');
  await chat(id, { action: 'talk' });
  v = await chat(id, { text: 'kya parking milegi zzq' });
  assert.equal(lastBot(v).text, 'Restaurant ko bata diya hai 🙏');
  assert.ok(v.inbox.some((m) => m.kind === 'message' && /parking/.test(m.text)));
  v = await chat(id, { text: 'aur ek baat zzq' }); // only the next message is copied
  assert.ok(!v.inbox.some((m) => /aur ek baat/.test(m.text)));
});

test('talk mode without AI: unmatched message gets forwarded note + fallback + buttons', async () => {
  const id = sid();
  await chat(id, { text: 'madad chahiye' });
  const v = await chat(id, { text: 'kya parking milegi zzq' });
  assert.equal(lastBot(v).text, `${S.hinglish.forwarded}\n${S.hinglish.fallback}`);
  assert.deepEqual(btnIds(lastBot(v)), ['menu', 'book', 'track']);
  assert.ok(v.inbox.some((m) => m.kind === 'message' && /parking/.test(m.text)));
});

test('AI prompt: strict reply language, placed after the history', async (t) => {
  t.after(() => ai.setClient(null));
  const calls = fakeAI('ok');
  await chat(sid(), { text: 'which dishes are spicy?' });
  const { contents, config } = calls[0];
  assert.match(contents, /Reply language \(mandatory, overrides the chat history\): plain English only, with NO Hindi or Hinglish/);
  assert.ok(contents.indexOf('Reply language') > contents.indexOf('Recent chat'));
  assert.match(config.systemInstruction, /Ignore the language of the recent chat history/);
  assert.doesNotMatch(config.systemInstruction, /menu mein nahi likha/);
});
