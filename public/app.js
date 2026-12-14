// Restaurant WhatsApp demo client: customer chat + owner dashboard, sharing one server session (polling).
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // WhatsApp-style formatting on already-escaped text: *bold*, _italic_, newlines.
  const fmt = (s) => esc(s).replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>').replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<em>$2</em>').replace(/\n/g, '<br>');
  const timeOf = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = $('log');
  const rs = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

  // ---------- session + view ----------
  const qs = new URLSearchParams(location.search);
  const validId = (x) => /^[A-Za-z0-9_-]{8,64}$/.test(x || '');
  let sid = qs.get('s');
  if (!validId(sid)) sid = localStorage.getItem('ss_sid');
  if (!validId(sid)) sid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
  localStorage.setItem('ss_sid', sid);
  const page = location.pathname.replace(/\/+$/, '');
  const mode = page === '/owner' ? 'owner' : page === '/whatsapp-demo' ? 'customer' : 'both';
  if (mode !== 'both') document.body.classList.add(`view-${mode}`);
  $('sid').textContent = sid;
  $('owner-link').href = `/owner?s=${sid}`;
  $('cust-link').href = `/whatsapp-demo?s=${sid}`;

  const wide = matchMedia('(min-width: 900px)');
  let tab = mode === 'owner' ? 'owner' : 'customer';
  const visible = (p) => mode === p || (mode === 'both' && (wide.matches || tab === p));
  function setTab(p) {
    tab = p;
    for (const name of ['customer', 'owner']) {
      $(name).classList.toggle('active', mode === 'both' ? name === p : name === mode);
      $(`tab-${name}`).setAttribute('aria-selected', String(name === p));
      if (name === p) badge(name, 0);
    }
    if (p === 'customer') scrollLog();
  }
  $('tab-customer').onclick = () => setTab('customer');
  $('tab-owner').onclick = () => setTab('owner');
  const unread = { customer: 0, owner: 0 };
  function badge(p, n) {
    unread[p] = n;
    const b = $(`tab-${p}`).querySelector('.tab-badge');
    b.hidden = !n;
    b.textContent = n;
  }
  setTab(tab);

  // ---------- state + API ----------
  const st = { seq: 0, messages: [], cart: { lines: [], totals: {} }, orders: [], bookings: [], inbox: [], settings: {}, summary: {}, alerts: [], loyalty: [], lang: localStorage.getItem('ss_lang') || 'en' };
  let busy = false;

  async function api(method, path, body) {
    const res = await fetch(`/api/s/${sid}${path}`, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, since: st.seq }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const seenOwner = new Set();
  let firstApply = true;
  function apply(v, { fresh = false } = {}) {
    // Server session was reset (e.g. from the other phone): clear and refetch everything on the next poll.
    if (fresh || v.seq < st.seq) { st.seq = 0; st.messages = []; lastCartSeq = 0; $('log').innerHTML = ''; }
    const incoming = v.messages.filter((m) => m.seq > st.seq);
    st.messages.push(...incoming);
    st.seq = Math.max(st.seq, v.seq);
    Object.assign(st, { cart: v.cart, orders: v.orders, bookings: v.bookings, inbox: v.inbox, settings: v.settings, summary: v.summary, alerts: v.alerts || [], loyalty: v.loyalty || [] });
    if (v.seq > 0 && v.lang && v.lang !== st.lang) { st.lang = v.lang; localStorage.setItem('ss_lang', v.lang); }
    // Pill shows the current language; tapping cycles English → Hinglish → हिंदी. Hinglish cards use English labels and names.
    $('lang').textContent = { en: 'English', hinglish: 'Hinglish', hi: 'हिंदी' }[st.lang] || 'English';

    renderChat(incoming);
    if (!visible('customer')) badge('customer', unread.customer + incoming.filter((m) => m.push).length);
    // Owner badge: new orders, bookings and customer messages.
    const keys = [...v.orders.filter((o) => !o.sample).map((o) => `o${o.id}`), ...v.bookings.filter((b) => !b.sample).map((b) => `b${b.id}`), ...v.inbox.filter((m) => m.kind !== 'reply').map((m) => `m${m.id}`), ...(v.alerts || []).map((a) => `a${a.id}`)];
    const fresh2 = keys.filter((k) => !seenOwner.has(k));
    fresh2.forEach((k) => seenOwner.add(k));
    if (!firstApply && fresh2.length && !visible('owner')) badge('owner', unread.owner + fresh2.length);
    renderOwner();
    if (!firstApply && mode !== 'owner') for (const m of incoming) if (m.pay && m.from === 'bot') openPay(m.pay); // auto-open the UPI sheet
    firstApply = false;
  }

  async function poll() {
    try { if (!busy) apply(await api('GET', `?since=${st.seq}`)); } catch { /* offline blip: try again */ }
    setTimeout(poll, document.hidden ? 5000 : 2000);
  }

  async function send(body, { typing = true } = {}) {
    busy = true;
    if (body.label || body.text) addOutgoingPreview(body.label || body.text);
    const tEl = typing ? showTyping() : null;
    try {
      const [v] = await Promise.all([api('POST', '/chat', body), typing ? sleep(450) : null]);
      removePreview();
      apply(v);
    } catch (e) {
      removePreview();
      toast(e.message);
    } finally {
      tEl && tEl.remove();
      busy = false;
    }
  }

  // ---------- chat rendering ----------
  const ticks = '<svg viewBox="0 0 16 11" aria-label="Read"><path fill="currentColor" d="M11.1.6 5.2 7.5 2.8 5.3 1.7 6.4l3.6 3.4L12.2 1.7zM14.4.6 8.5 7.5l-.9-.8-1.1 1.2 2.1 1.9L15.5 1.7z"/></svg>';
  let lastCartSeq = 0;
  function scrollLog() { requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; }); }

  function renderChat(incoming) {
    refreshLiveCart();
    if (!incoming.length) return;
    if (!log.querySelector('.day')) log.insertAdjacentHTML('afterbegin', '<div class="day">Today</div>');
    for (const m of incoming) {
      if (m.card && m.card.kind === 'cart') lastCartSeq = m.seq;
      log.appendChild(messageEl(m));
    }
    refreshLiveCart();
    scrollLog();
  }

  function messageEl(m) {
    const row = document.createElement('div');
    const out = m.from === 'user';
    row.className = `row ${out ? 'out' : 'in'}${m.buttons && m.buttons.length ? ' has-btns' : ''}`;
    row.dataset.seq = m.seq;
    let html = `<div class="bubble">${m.agent ? `<span class="agent">${esc(m.agent)}</span>` : ''}${fmt(m.text)}`;
    if (m.card) html += `<div class="card" data-kind="${esc(m.card.kind)}">${cardHtml(m.card, m.seq)}</div>`;
    html += `<span class="meta">${timeOf(m.ts)}${out ? ticks : ''}</span>`;
    if (m.list) html += `<button class="list-btn" type="button" data-list>☰ ${esc(m.list.button)}</button>`;
    html += '</div>';
    if (m.buttons && m.buttons.length) html += `<div class="wa-btns">${m.buttons.map((b, i) => `<button type="button" data-btn="${i}">${b.url ? '↗ ' : ''}${esc(b.title)}</button>`).join('')}</div>`;
    row.innerHTML = html;
    row.addEventListener('click', (e) => {
      const b = e.target.closest('[data-btn]');
      if (b) return press(m.buttons[Number(b.dataset.btn)]);
      if (e.target.closest('[data-list]')) return openSheet(m.list);
      const q = e.target.closest('[data-q]');
      if (q && !busy) send({ action: `${q.dataset.q}:${q.dataset.id}` }, { typing: false });
    });
    return row;
  }

  const L = (en, hi) => (st.lang === 'hi' ? hi : en);
  const lname = (l) => (st.lang === 'hi' && l.nameHi) || l.name;
  function totalsRows(t, mode) {
    let h = `<tr class="sep"><td>${L('Subtotal', 'सबटोटल')}</td><td class="r">${rs(t.subtotal)}</td></tr>`;
    if (t.discount) h += `<tr class="disc"><td>${L('Discount', 'छूट')} (${esc(t.code)})</td><td class="r">−${rs(t.discount)}</td></tr>`;
    if (t.pointsOff) h += `<tr class="disc"><td>${L('Loyalty points', 'लॉयल्टी पॉइंट')}</td><td class="r">−${rs(t.pointsOff)}</td></tr>`;
    if (t.packing) h += `<tr><td>${L('Packing', 'पैकिंग')}</td><td class="r">${rs(t.packing)}</td></tr>`;
    if (mode !== 'pickup' && mode !== 'dinein') h += `<tr><td>${L('Delivery fee', 'डिलीवरी चार्ज')}</td><td class="r">${t.delivery ? rs(t.delivery) : L('FREE', 'फ्री')}</td></tr>`;
    return h + `<tr class="tot"><td>${L('Total', 'कुल')}</td><td class="r">${rs(t.total)}</td></tr>`;
  }
  const modeName = (mo) => ({ delivery: L('Delivery', 'होम डिलीवरी'), pickup: L('Pickup', 'पिकअप'), dinein: L('Dine-in', 'रेस्टोरेंट में') })[mo] || '';

  function cardHtml(c, seq, live = false) {
    const lines = live ? st.cart.lines : c.lines || [];
    const t = live ? st.cart.totals : c.totals;
    if (c.kind === 'cart') {
      if (!lines.length) return `<p class="muted">${L('Cart is empty.', 'कार्ट खाली है।')}</p>`;
      const rows = lines.map((l) => `<tr><td>${esc(lname(l))}<br>${live
        ? `<span class="qty"><button data-q="dec" data-id="${esc(l.id)}" aria-label="Less">−</button><span>${l.qty}</span><button data-q="inc" data-id="${esc(l.id)}" aria-label="More">+</button><button class="rm" data-q="rm" data-id="${esc(l.id)}">${L('Remove', 'हटाएँ')}</button></span>`
        : `<span class="muted">× ${l.qty}</span>`}</td><td class="r">${rs(l.price * l.qty)}</td></tr>`).join('');
      return `<table>${rows}${totalsRows(t)}</table><div class="muted">${esc(c.note || '')}</div>`;
    }
    const rows = lines.map((l) => `<tr${l.reward ? ' class="disc"' : ''}><td>${l.qty} × ${esc(lname(l))}</td><td class="r">${l.reward ? L('FREE', 'फ्री') : rs(l.price * l.qty)}</td></tr>`).join('');
    if (c.kind === 'bill') {
      return `<div class="muted">${esc(modeName(c.mode))}${c.where ? ' · ' + esc(c.where) : ''}</div><table>${rows}${totalsRows(t, c.mode)}</table>`;
    }
    if (c.kind === 'receipt') {
      return `<div class="receipt-head"><span>${esc(c.no)}</span><span>${esc(c.time)}</span></div><div class="muted">${esc(modeName(c.mode))} · ${esc(c.payment)}</div><table>${rows}${totalsRows(t, c.mode)}</table>${c.points ? `<div class="points">${esc(c.points)}</div>` : ''}<span class="stamp">${esc(c.note)}</span>`;
    }
    return '';
  }

  // Only the newest cart card is live (with +/− controls); older ones keep their snapshot.
  function refreshLiveCart() {
    for (const el of log.querySelectorAll('.card[data-kind="cart"]')) {
      const seq = Number(el.closest('.row').dataset.seq);
      const m = st.messages.find((x) => x.seq === seq);
      if (m) el.innerHTML = cardHtml(m.card, seq, seq === lastCartSeq);
    }
  }

  let previewEl = null;
  function addOutgoingPreview(text) {
    previewEl = messageEl({ from: 'user', text, ts: Date.now(), seq: 0 });
    log.appendChild(previewEl);
    scrollLog();
  }
  function removePreview() { previewEl && previewEl.remove(); previewEl = null; }
  function showTyping() {
    const el = document.createElement('div');
    el.className = 'typing';
    el.innerHTML = '<i></i><i></i><i></i>';
    log.appendChild(el);
    scrollLog();
    return el;
  }

  function press(b) {
    if (!b) return;
    if (b.url) return window.open(b.url, '_blank', 'noopener'); // WhatsApp-style CTA link button
    if (busy) return;
    if (b.id.startsWith('openpay:')) {
      const m = [...st.messages].reverse().find((x) => x.pay && x.pay.orderId === b.id.slice(8));
      return m && openPay(m.pay);
    }
    send({ action: b.id, label: b.title });
  }

  // ---------- list bottom sheet ----------
  const sheet = $('sheet');
  function openSheet(list) {
    $('sheet-title').textContent = list.button;
    $('sheet-body').innerHTML = list.sections.map((s, si) => `<div class="sheet-sec">${esc(s.title)}</div>${s.rows.map((r, ri) => `<button class="sheet-row" type="button" data-r="${si}:${ri}"><div><strong>${esc(r.title)}</strong>${r.description ? `<small>${esc(r.description)}</small>` : ''}</div><i aria-hidden="true"></i></button>`).join('')}`).join('');
    $('sheet-body').onclick = (e) => {
      const r = e.target.closest('[data-r]');
      if (!r) return;
      const [si, ri] = r.dataset.r.split(':').map(Number);
      closeSheet();
      press(list.sections[si].rows[ri]);
    };
    sheet.hidden = false;
    sheet.querySelector('.sheet-x').focus();
  }
  function closeSheet() { sheet.hidden = true; $('sheet-body').innerHTML = ''; }
  sheet.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });

  // ---------- simulated UPI ----------
  const paid = new Set();
  let payFor = null;
  function openPay(p) {
    if (paid.has(p.orderId) || !st.messages.length) return;
    payFor = p;
    $('pay-payee').textContent = p.payee;
    $('pay-upi').textContent = `UPI ID: ${p.upi}`;
    $('pay-amt').textContent = rs(p.amount);
    $('pay-btn').textContent = `Pay ${rs(p.amount)} (demo)`;
    $('pay-btn').disabled = false;
    $('pay-done').hidden = true;
    document.querySelector('.pay-body').hidden = false;
    $('pay').hidden = false;
    $('pay-btn').focus();
  }
  $('pay-x').onclick = () => { $('pay').hidden = true; };
  $('pay-btn').onclick = async () => {
    if (!payFor) return;
    const p = payFor;
    $('pay-btn').disabled = true;
    $('pay-btn').textContent = 'Processing (demo)…';
    await sleep(900);
    try {
      busy = true;
      const v = await api('POST', '/pay', { orderId: p.orderId });
      paid.add(p.orderId);
      document.querySelector('.pay-body').hidden = true;
      $('pay-done').hidden = false;
      $('pay-btn').textContent = 'Done';
      await sleep(900);
      $('pay').hidden = true;
      apply(v);
    } catch (e) {
      paid.add(p.orderId);
      $('pay').hidden = true;
      toast(e.message);
    } finally { busy = false; }
  };

  // ---------- composer + language ----------
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('msg').value.trim();
    if (!text || busy) return;
    $('msg').value = '';
    send({ text: text.slice(0, 300) });
  });
  $('lang').onclick = () => {
    const next = { en: 'hinglish', hinglish: 'hi' }[st.lang] || 'en';
    localStorage.setItem('ss_lang', next);
    send({ action: `lang:${next}` });
  };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSheet(); $('pay').hidden = true; } });

  // ---------- owner dashboard ----------
  const FLOWS = { delivery: ['accepted', 'preparing', 'out_for_delivery', 'delivered'], pickup: ['accepted', 'preparing', 'ready', 'picked_up'], dinein: ['accepted', 'preparing', 'served'] };
  const NEXT_LABEL = { accepted: 'Accept', preparing: 'Start preparing', out_for_delivery: 'Out for delivery', delivered: 'Delivered', ready: 'Ready for pickup', picked_up: 'Picked up', served: 'Served' };
  const ST_LABEL = { placed: 'New', accepted: 'Accepted', preparing: 'Preparing', out_for_delivery: 'Out for delivery', delivered: 'Delivered', ready: 'Ready', picked_up: 'Picked up', served: 'Served' };
  const QUICK = ['Ji, 5 minute mein call karte hain 🙏', 'Aapka order 10 minute mein nikal raha hai 🛵', 'Sorry, ye item abhi available nahi hai', 'Thank you! Phir se order kijiye 🙏'];
  $('quick').innerHTML = QUICK.map((q, i) => `<button type="button" data-i="${i}">${esc(q)}</button>`).join('');
  $('quick').onclick = (e) => { const b = e.target.closest('[data-i]'); if (b) owner({ op: 'reply', text: QUICK[b.dataset.i] }); };
  $('reply-form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('reply').value.trim();
    if (text) { $('reply').value = ''; owner({ op: 'reply', text }); }
  };
  $('auto').onchange = () => owner({ op: 'settings', autoAdvance: $('auto').checked });
  $('sample').onclick = () => owner({ op: 'sample' });
  $('reset').onclick = async () => {
    if (!confirm('Reset this demo? Orders, bookings and chat will be cleared.')) return;
    await owner({ op: 'reset' }, true);
    seenOwner.clear(); paid.clear(); lastCartSeq = 0;
    send({ action: st.lang !== 'en' ? `lang:${st.lang}` : 'home' }, { typing: false });
  };

  async function owner(body, fresh = false) {
    try {
      busy = true;
      apply(await api('POST', '/owner', body), { fresh });
    } catch (e) { toast(e.message); ownerSig = ''; renderOwner(); } finally { busy = false; } // re-enable buttons on failure
  }

  let ownerSig = '';
  function renderOwner() {
    const sig = JSON.stringify([st.orders.map((o) => [o.id, o.status, o.rating]), st.bookings.map((b) => [b.id, b.status]), st.inbox.length, st.settings, st.summary, st.alerts, st.loyalty]);
    if (sig === ownerSig) return;
    ownerSig = sig;
    $('auto').checked = st.settings.autoAdvance !== false;
    const finalOf = (o) => FLOWS[o.mode].at(-1);
    const active = st.orders.filter((o) => o.status !== finalOf(o)).reverse();
    const done = st.orders.filter((o) => o.status === finalOf(o)).reverse();
    $('n-active').textContent = active.length;
    $('n-done').textContent = done.length;
    $('orders').innerHTML = active.length ? active.map(orderCard).join('') : '<p class="empty">No active orders. Place one from the customer chat.</p>';
    $('done').innerHTML = done.length ? done.map((o) => `<div><span>${esc(o.no)} · ${esc(timeOf(o.createdAt))} · ${o.lines.reduce((a, l) => a + l.qty, 0)} items${o.sample ? ' <span class="sample-tag">sample data</span>' : ''}</span><span>${rs(o.totals.total)}${o.rating ? ` · ${o.rating}★` : ''}</span></div>`).join('') : '<p class="empty">Nothing yet.</p>';

    const bk = [...st.bookings].reverse();
    $('n-book').textContent = bk.length;
    $('bookings').innerHTML = bk.length ? bk.map((b) => `<div class="o-card">
      <div class="o-card-top"><strong>${esc(b.name)} · ${esc(b.guests)} guests</strong><span class="o-time">${esc(b.id)}</span></div>
      <div class="chips"><span class="chip">${esc(b.date)}</span><span class="chip">${esc(b.time)}</span><span class="chip ${b.status === 'booked' ? 'warn' : 'ok'}">${esc({ booked: 'New', confirmed: 'Confirmed', seated: 'Seated' }[b.status])}</span>${b.sample ? '<span class="sample-tag">sample data</span>' : ''}</div>
      ${b.sample || b.status === 'seated' ? '' : `<div class="o-row-btns"><button class="o-btn ${b.status === 'booked' ? 'primary' : ''}" data-bk="confirm" data-id="${esc(b.id)}" ${b.status !== 'booked' ? 'disabled' : ''}>Confirm</button><button class="o-btn ${b.status === 'confirmed' ? 'primary' : ''}" data-bk="seat" data-id="${esc(b.id)}">Seated</button></div>`}
    </div>`).join('') : '<p class="empty">No bookings yet.</p>';

    $('inbox').innerHTML = st.inbox.length ? st.inbox.map((m) => `<div class="o-msg ${esc(m.kind)}"><small>${m.kind === 'reply' ? 'You' : 'Customer'} · ${esc(timeOf(m.at))}</small>${esc(m.text)}</div>`).join('') : '<p class="empty">No messages. Try “Talk to restaurant” in the chat.</p>';
    $('inbox').scrollTop = $('inbox').scrollHeight;

    const open = st.alerts.filter((a) => a.status === 'open').reverse();
    $('alerts').innerHTML = open.map((a) => `<div class="alert" role="alert">
      <div class="alert-top"><strong>⚠️ Unhappy customer</strong><span>${'★'.repeat(a.rating)}${'☆'.repeat(5 - a.rating)}</span></div>
      <div class="alert-meta">Order ${esc(a.no)} · rated ${a.rating}/5 · ${esc(timeOf(a.at))}${a.called ? ' · <b>Called ✓</b>' : ''}</div>
      <p class="alert-text">${a.complaint ? `“${esc(a.complaint)}”` : '<em>Waiting for the customer to say what went wrong…</em>'}</p>
      <div class="o-row-btns"><button class="o-btn" data-al="called" data-id="${esc(a.id)}" ${a.called ? 'disabled' : ''}>📞 Mark as called (demo)</button><button class="o-btn primary" data-al="resolved" data-id="${esc(a.id)}">Resolved</button></div>
    </div>`).join('');

    $('loyalty').innerHTML = st.loyalty.map((c) => `<div class="loy"><div><strong>${esc(c.name)}</strong>${c.sample ? ' <span class="sample-tag">sample data</span>' : ''}<small>${esc(c.phone)} · ${c.orders} orders</small></div>
      <div class="loy-pts"><b>${c.points}</b><small>${c.points >= 500 ? '₹100 off ready' : c.points >= 200 ? 'Free dessert ready' : `${200 - c.points} to dessert`}</small></div></div>`).join('');

    const s = st.summary;
    $('sum-sample').hidden = !s.sample;
    $('tiles').innerHTML = [[s.orders, 'Orders'], [rs(s.revenue || 0), 'Revenue'], [rs(s.aov || 0), 'Avg order value'], [s.bookings, 'Bookings'], [s.rating ? `${s.rating} ★` : '—', `Avg rating${s.ratedCount ? ` (${s.ratedCount})` : ''}`]]
      .map(([b, l]) => `<div class="tile"><b>${esc(b)}</b><span>${esc(l)}</span></div>`).join('');
    $('top-dishes').innerHTML = s.top && s.top.length ? `<ul class="top3">${s.top.map((d, i) => `<li><span>${i + 1}. ${esc(d.name)}</span><span>${d.qty} sold</span></li>`).join('')}</ul>` : '';
  }

  function orderCard(o) {
    const flow = FLOWS[o.mode];
    const idx = flow.indexOf(o.status);
    const next = flow[idx + 1];
    const where = o.mode === 'delivery' ? `📍 ${o.locality || ''} · ${o.address || ''}` : o.mode === 'dinein' ? `🍽️ ${o.table || ''}` : '🛍️ Customer picks up at counter';
    const payChip = o.paid ? `<span class="chip ok">${o.payment === 'upi' ? 'Paid · UPI (demo)' : 'Cash collected'}</span>` : `<span class="chip warn">${o.mode === 'delivery' ? 'Cash on delivery' : 'Cash at counter'} · due</span>`;
    return `<div class="o-card ${o.status === 'placed' ? 'new' : ''}">
      <div class="o-card-top"><strong>${esc(o.no)}</strong><span class="o-time">${esc(timeOf(o.createdAt))}</span></div>
      <div class="chips"><span class="chip st">${esc(ST_LABEL[o.status])}</span><span class="chip">${esc({ delivery: 'Delivery', pickup: 'Pickup', dinein: 'Dine-in' }[o.mode])}</span>${payChip}</div>
      <ul class="o-items">${o.lines.map((l) => `<li><span>${l.qty} × ${esc(l.name)}</span><span>${rs(l.price * l.qty)}</span></li>`).join('')}</ul>
      <div class="o-total"><span>Total</span><span>${rs(o.totals.total)}</span></div>
      <div class="o-where">${esc(where)}</div>
      <div class="steps" aria-hidden="true">${flow.map((_, i) => `<span class="${i <= idx ? 'on' : ''}"></span>`).join('')}</div>
      ${next ? `<button class="o-btn primary big" data-adv="${esc(o.id)}" data-to="${next}">${esc(NEXT_LABEL[next])} → send on WhatsApp</button>` : ''}
    </div>`;
  }

  $('owner').addEventListener('click', (e) => {
    const a = e.target.closest('[data-adv]');
    if (a) { a.disabled = true; return owner({ op: 'advance', orderId: a.dataset.adv, to: a.dataset.to }); }
    const b = e.target.closest('[data-bk]');
    if (b) { b.disabled = true; return owner({ op: 'booking', bookingId: b.dataset.id, action: b.dataset.bk }); }
    const al = e.target.closest('[data-al]');
    if (al) { al.disabled = true; owner({ op: 'alert', alertId: al.dataset.id, action: al.dataset.al }); }
  });

  // ---------- toast ----------
  function toast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#111827;color:#fff;padding:9px 14px;border-radius:10px;font-size:.85rem;z-index:99;max-width:90vw';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  // ---------- boot ----------
  (async () => {
    try {
      const v = await api('GET', '?since=0');
      apply(v);
      // New session: greet (in the saved language). The owner-only page never starts the chat.
      if (!v.messages.length && mode !== 'owner') await send({ action: st.lang !== 'en' ? `lang:${st.lang}` : 'home' }, { typing: false });
    } catch (e) { toast('Could not connect. Retrying…'); }
    poll();
  })();
})();
