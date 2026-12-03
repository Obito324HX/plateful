import { api } from './api.js';
import { esc, money, store, fmtDateTime } from './util.js';

const mapUrl = (place) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(String(place) + ', Lusaka, Zambia');
const $ = (s) => document.querySelector(s);
const app = $('#app');
const SCREEN = document.body.dataset.screen; // 'kitchen' or 'rider'
const ALLOWED = SCREEN === 'kitchen' ? ['kitchen', 'admin'] : ['rider', 'admin'];
const DEMO = ['localhost', '127.0.0.1'].includes(location.hostname) || location.hash.includes('demo');

const S = { user: null, orders: [], view: 'active', seen: null, sound: store.get('pf.sound', false), poll: null, lastOk: 0 };

const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); };
const showErr = (el, msg) => { el.innerHTML = `<p class="alert error" role="alert">${esc(msg)}</p>`; };
function busy(btn, on) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin"></span>'; }
  else { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }
}

// ---------------------------------------------------------------- sheets
let lastFocus = null;
function openSheet(html) {
  lastFocus = document.activeElement;
  $('#overlay').innerHTML = `<div class="overlay" data-action="bg"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const f = $('#overlay').querySelector('input, textarea, button:not(.x)'); if (f) f.focus();
}
const closeSheet = () => { $('#overlay').innerHTML = ''; document.body.style.overflow = ''; if (lastFocus && lastFocus.focus) lastFocus.focus(); lastFocus = null; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// Keep Tab inside an open dialog so keyboard users cannot wander into the page behind it.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const sheet = document.querySelector('#overlay .sheet');
  if (!sheet) return;
  const items = [...sheet.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (!sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// ---------------------------------------------------------------- sound
let audio = null;
function beep() {
  if (!S.sound) return;
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    [880, 1175].forEach((f, i) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = f; o.connect(g); g.connect(audio.destination);
      const t = audio.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      o.start(t); o.stop(t + 0.18);
    });
  } catch (e) { /* no sound available */ }
}

// ---------------------------------------------------------------- session
async function start() {
  try { S.user = (await api.get('/auth/me')).user; } catch (e) { S.user = null; }
  paintWho();
  if (!S.user) return loginScreen();
  if (!ALLOWED.includes(S.user.role)) return wrongRole();
  await refresh(true);
  S.poll = setInterval(() => refresh(false), 5000);
}

function paintWho() {
  $('#who').textContent = S.user ? S.user.fullName : 'Log in';
  $('#live').hidden = !S.user || !ALLOWED.includes(S.user.role);
}

function loginScreen() {
  const demo = DEMO ? `
    <details class="demo" open><summary>Demo accounts</summary>
      <p class="hint" style="margin-top:6px">Tap one to fill the email. Password: <b>Plateful#2026</b></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
        ${['kitchen', 'rider', 'admin'].map((r) => `<button class="chip" type="button" data-action="fill" data-email="${r}@plateful.test">${r}</button>`).join('')}
      </div></details>` : '';
  app.innerHTML = `<div class="wrap"><div class="panel block-box">
    <h2 style="font-size:24px">Staff log in</h2>
    <p class="hint" style="margin-top:4px">${SCREEN === 'kitchen' ? 'Kitchen' : 'Rider'} screen</p>
    <form id="login" novalidate>
      <div class="field"><label for="em">Email</label><input id="em" name="email" type="email" autocomplete="username" required></div>
      <div class="field"><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required></div>
      <div id="err"></div>
      <button class="btn block" style="margin-top:18px" type="submit">Log in</button>
    </form>${demo}</div></div>`;
}

function wrongRole() {
  app.innerHTML = `<div class="wrap"><div class="panel block-box"><h2>This screen is for ${SCREEN} staff</h2>
    <p class="hint" style="margin-top:6px">You are logged in as ${esc(S.user.fullName)} (${esc(S.user.role)}).</p>
    <button class="btn ghost block" style="margin-top:16px" type="button" data-action="logout">Log out</button></div></div>`;
}

// ---------------------------------------------------------------- loading orders
async function refresh(first) {
  try {
    const path = SCREEN === 'kitchen' ? `/kitchen/orders?view=${S.view}` : '/rider/orders';
    const { orders } = await api.get(path);
    S.lastOk = Date.now();
    $('#live').textContent = 'Live'; $('#live').classList.remove('stale');
    const ids = new Set(orders.filter((o) => o.status === 'placed').map((o) => o.id));
    if (S.seen && S.view === 'active') {
      const fresh = [...ids].filter((id) => !S.seen.has(id));
      if (fresh.length) beep();
      orders.forEach((o) => { o.fresh = fresh.includes(o.id); });
    }
    if (S.view === 'active') S.seen = ids;
    const sig = JSON.stringify(orders.map((o) => [o.id, o.status, o.riderId]));
    if (first || sig !== S.sig || S.dirty) { S.orders = orders; S.sig = sig; S.dirty = false; draw(); }
    else drawAges();
  } catch (e) {
    if (e.status === 401) { S.user = null; clearInterval(S.poll); paintWho(); return loginScreen(); }
    $('#live').textContent = 'Offline'; $('#live').classList.add('stale');
    if (first) app.innerHTML = `<div class="wrap"><div class="empty"><h2>Could not load orders</h2><p>${esc(e.message)}</p><button class="btn" data-action="retry">Try again</button></div></div>`;
  }
}

// ---------------------------------------------------------------- drawing
const minutesAgo = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));

function ticket(o) {
  const courier = o.zone && o.zone.type === 'courier';
  const when = o.scheduledFor ? `<span class="tag sched">${esc(fmtDateTime(o.scheduledFor))}</span>` : '';
  const kind = o.orderType === 'pickup' ? '<span class="tag pickup">Pickup</span>' : `<span class="tag delivery">Delivery</span>${courier ? '<span class="tag courier">Courier</span>' : ''}`;
  const since = o.placedAt || o.createdAt;
  const late = !o.scheduledFor && ['placed', 'accepted'].includes(o.status) && minutesAgo(since) >= 10;
  const items = o.items.map((i) => `<li><span class="q">${i.quantity}×</span><span>${esc(i.name)}</span>${i.options && i.options.length ? `<span class="o">${esc(i.options.map((x) => x.name || x).join(', '))}</span>` : ''}</li>`).join('');
  const dest = o.orderType === 'delivery' ? `<div class="t-who"><b>${esc(o.zone ? o.zone.name : '')}</b> · ${esc(o.deliveryAddress || '')}${o.deliveryNotes ? `<br>${esc(o.deliveryNotes)}` : ''}${o.deliveryAddress ? `<br><a class="maplink" href="${esc(mapUrl(o.deliveryAddress))}" target="_blank" rel="noopener">Open in Google Maps</a>` : ''}</div>` : '';
  const who = o.customer ? `<div class="t-who">${esc(o.customer.name)}${o.customer.phone ? ` · <a href="tel:${esc(o.customer.phone)}">${esc(o.customer.phone)}</a>` : ''}</div>` : '';
  return `<article class="ticket ${o.status === 'placed' ? 'new' : ''} ${o.fresh ? 'fresh' : ''}" data-id="${o.id}">
    <div class="t-head"><span class="t-no">${esc(o.orderNo)}</span><span class="t-age ${late ? 'late' : ''}" data-since="${esc(since)}" data-sched="${o.scheduledFor ? 1 : 0}">${o.scheduledFor ? '' : minutesAgo(since) + ' min ago'}</span></div>
    <div class="t-tags">${kind}${when}<span class="tag">${money(o.total)}</span></div>
    <ul class="t-items">${items}</ul>
    ${o.customerNote ? `<div class="t-note"><b>Note:</b> ${esc(o.customerNote)}</div>` : ''}
    ${dest}${who}
    ${actions(o, courier)}
  </article>`;
}

function btn(label, status, id, cls = '') { return `<button class="btn ${cls}" type="button" data-action="move" data-id="${id}" data-to="${status}">${label}</button>`; }

function actions(o, courier) {
  const id = o.id;
  if (SCREEN === 'rider') {
    if (o.status === 'ready') return `<div class="t-actions">${btn('Pick up and go', 'out_for_delivery', id, 'go')}</div>`;
    if (o.status === 'out_for_delivery') {
      return `<div class="t-actions two">${btn('Delivered', 'delivered', id, 'go')}<button class="btn ghost" type="button" data-action="fail-open" data-id="${id}">Could not deliver</button></div>`;
    }
    if (o.status === 'awaiting_confirmation') return '<div class="t-wait">Waiting for the customer to confirm</div>';
    return '';
  }
  switch (o.status) {
    case 'placed':
      return `<div class="t-actions two">${btn('Accept', 'accepted', id, 'go')}<button class="btn ghost" type="button" data-action="reject-open" data-id="${id}">Reject</button></div>`;
    case 'accepted': return `<div class="t-actions">${btn('Start cooking', 'preparing', id)}</div>`;
    case 'preparing': return `<div class="t-actions">${btn('Mark ready', 'ready', id, 'go')}</div>`;
    case 'ready':
      if (o.orderType === 'pickup') return `<div class="t-actions">${btn('Handed to customer', 'collected', id, 'go')}</div>`;
      return courier
        ? `<div class="t-actions">${btn('Courier has collected it', 'out_for_delivery', id)}</div>`
        : '<div class="t-wait">Waiting for a rider</div>';
    case 'out_for_delivery':
      return `<div class="t-actions two">${btn('Delivered', 'delivered', id, 'go')}<button class="btn ghost" type="button" data-action="fail-open" data-id="${id}">Failed</button></div>`;
    case 'awaiting_confirmation': return '<div class="t-wait">Waiting for the customer to confirm</div>';
    default: return '';
  }
}

function lane(title, list) {
  return `<section class="lane"><h2>${title} <b>${list.length}</b></h2>${list.length ? `<div class="grid">${list.map(ticket).join('')}</div>` : '<div class="empty-lane">Nothing here</div>'}</section>`;
}

function draw() {
  const by = (s) => S.orders.filter((o) => o.status === s);
  let body;
  if (SCREEN === 'rider') {
    const mine = by('out_for_delivery'), ready = by('ready'), waiting = by('awaiting_confirmation');
    body = lane('On your bike', mine) + (waiting.length ? lane('Waiting for the customer', waiting) : '') + lane('Ready to collect', ready);
    document.title = `(${ready.length}) E-Foods Rider`;
  } else if (S.view === 'scheduled') {
    body = S.orders.length ? lane('Booked for later days', S.orders) : '<div class="empty-lane" style="padding:50px 0">No orders booked for later days.</div>';
  } else {
    body = lane('New', by('placed')) + lane('Accepted', by('accepted')) + lane('Cooking', by('preparing')) + lane('Ready', by('ready')) + ((by('out_for_delivery').length + by('awaiting_confirmation').length) ? lane('Out with courier', by('out_for_delivery').concat(by('awaiting_confirmation'))) : '');
    document.title = `(${by('placed').length}) E-Foods`;
  }
  const tabs = SCREEN === 'kitchen' ? `
    <div class="bar-tabs">
      <button class="tab" type="button" data-action="view" data-view="active" aria-pressed="${S.view === 'active'}">Today</button>
      <button class="tab" type="button" data-action="view" data-view="scheduled" aria-pressed="${S.view === 'scheduled'}">Booked for later</button>
      <span class="spacer"></span>
      <button class="sound" type="button" data-action="sound">${S.sound ? '🔔 Sound on' : '🔕 Sound off'}</button>
    </div>` : `<div class="bar-tabs"><span class="spacer"></span><button class="sound" type="button" data-action="sound">${S.sound ? '🔔 Sound on' : '🔕 Sound off'}</button></div>`;
  app.innerHTML = `<div class="wrap wide">${tabs}${SCREEN === 'rider' ? '<div id="geo-bar" class="hint" style="margin:6px 0"></div>' : ''}${body}</div>`;
  if (SCREEN === 'rider') syncSharing();
}

function drawAges() {
  document.querySelectorAll('.t-age[data-since]').forEach((el) => {
    if (el.dataset.sched === '1') return;
    el.textContent = minutesAgo(el.dataset.since) + ' min ago';
  });
}

// ---------------------------------------------------------------- sharing the rider's location
// While a delivery is on the way, this phone sends its position every few seconds so the customer can follow on a map.
const GEO = { watch: null, last: 0, state: 'off' };
const onTheWay = () => S.orders.filter((o) => o.status === 'out_for_delivery');

function paintGeo() {
  const el = $('#geo-bar');
  if (!el) return;
  if (!onTheWay().length) { el.innerHTML = ''; return; }
  const msg = {
    on: '📍 Sharing your location with the customer.',
    asking: '📍 Allow location when your phone asks, so the customer can follow you.',
    denied: '📍 Location is blocked. Turn it on in your browser settings, then tap Try again.',
    unsupported: '📍 This phone cannot share its location.',
    off: '📍 Location sharing is off.',
  }[GEO.state] || '';
  el.innerHTML = esc(msg) + (GEO.state === 'denied' || GEO.state === 'off' ? ' <button class="chip" type="button" data-action="geo-start">Try again</button>' : '');
}

function stopSharing() {
  if (GEO.watch !== null && navigator.geolocation) navigator.geolocation.clearWatch(GEO.watch);
  GEO.watch = null; GEO.state = 'off';
}

function startSharing() {
  if (!navigator.geolocation) { GEO.state = 'unsupported'; return paintGeo(); }
  if (GEO.watch !== null) navigator.geolocation.clearWatch(GEO.watch);
  GEO.state = 'asking';
  GEO.watch = navigator.geolocation.watchPosition(onPosition, (err) => {
    GEO.state = err.code === 1 ? 'denied' : 'asking';
    if (err.code === 1) { navigator.geolocation.clearWatch(GEO.watch); GEO.watch = null; }
    paintGeo();
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  paintGeo();
}

async function onPosition(p) {
  GEO.state = 'on';
  paintGeo();
  const now = Date.now();
  if (now - GEO.last < 8000) return;
  GEO.last = now;
  const { latitude: lat, longitude: lng, accuracy } = p.coords;
  for (const o of onTheWay()) {
    try { await api.post(`/orders/${o.id}/location`, { lat, lng, accuracy: Math.round(accuracy) }); } catch (e) { /* the next position will try again */ }
  }
}

function syncSharing() {
  if (!onTheWay().length) { if (GEO.watch !== null) stopSharing(); return paintGeo(); }
  if (GEO.watch === null && GEO.state !== 'denied' && GEO.state !== 'unsupported') startSharing();
  paintGeo();
}

// ---------------------------------------------------------------- actions
async function move(el, id, to) {
  busy(el, true);
  try {
    await api.post(`/orders/${id}/status`, { status: to });
    S.dirty = true; await refresh(false);
  } catch (e) {
    busy(el, false);
    toast(e.message);
  }
}

function rejectSheet(id) {
  openSheet(`<div class="sheet-head"><h2>Reject this order?</h2><button class="x" type="button" data-action="close" aria-label="Close">×</button></div>
    <p class="hint" style="margin-top:6px">The customer is refunded in full and told why.</p>
    <div class="field"><label for="why">Reason</label>
      <select id="why-pick" data-change="reason"><option>An item has run out</option><option>We are too busy right now</option><option>We are closing early</option><option value="">Other…</option></select>
      <input id="why" type="text" maxlength="200" value="An item has run out"></div>
    <div id="err"></div>
    <button class="btn block" style="margin-top:16px" type="button" data-action="reject-go" data-id="${id}">Reject and refund</button>`);
}
function failSheet(id) {
  openSheet(`<div class="sheet-head"><h2>Could not deliver?</h2><button class="x" type="button" data-action="close" aria-label="Close">×</button></div>
    <p class="hint" style="margin-top:6px">Use this when the customer cannot be reached or refuses the order. Failed deliveries are not refunded.</p>
    <div class="field"><label for="why">What happened</label><input id="why" type="text" maxlength="200" placeholder="Phone off, no one at the gate…"></div>
    <div id="err"></div>
    <button class="btn block" style="margin-top:16px" type="button" data-action="fail-go" data-id="${id}">Mark as failed delivery</button>`);
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  if (a === 'bg') { if (e.target === el) closeSheet(); return; }
  if (a === 'close') return closeSheet();
  if (a === 'fill') { $('#em').value = el.dataset.email; $('#pw').focus(); return; }
  if (a === 'retry') return refresh(true);
  if (a === 'geo-start') return startSharing();
  if (a === 'who') {
    if (!S.user) return;
    return openSheet(`<div class="sheet-head"><h2>${esc(S.user.fullName)}</h2><button class="x" type="button" data-action="close" aria-label="Close">×</button></div>
      <p class="hint" style="margin-top:4px">${esc(S.user.role)}</p><button class="btn ghost block" style="margin-top:16px" type="button" data-action="logout">Log out</button>`);
  }
  if (a === 'logout') {
    try { await api.post('/auth/logout'); } catch (err) { /* ignore */ }
    stopSharing(); clearInterval(S.poll); S.user = null; S.seen = null; closeSheet(); paintWho(); return loginScreen();
  }
  if (a === 'view') { S.view = el.dataset.view; S.seen = S.view === 'active' ? null : S.seen; return refresh(true); }
  if (a === 'sound') { S.sound = !S.sound; store.set('pf.sound', S.sound); if (S.sound) beep(); return draw(); }
  if (a === 'move') return move(el, el.dataset.id, el.dataset.to);
  if (a === 'reject-open') return rejectSheet(el.dataset.id);
  if (a === 'fail-open') return failSheet(el.dataset.id);
  if (a === 'reject-go' || a === 'fail-go') {
    const reason = $('#why').value.trim();
    if (a === 'reject-go' && reason.length < 3) return showErr($('#err'), 'Give a reason.');
    busy(el, true);
    try {
      if (a === 'reject-go') await api.post(`/orders/${el.dataset.id}/reject`, { reason });
      else await api.post(`/orders/${el.dataset.id}/status`, { status: 'failed_delivery', note: reason || undefined });
      closeSheet(); toast(a === 'reject-go' ? 'Order rejected and refunded' : 'Marked as failed delivery');
      S.dirty = true; await refresh(false);
    } catch (err) { busy(el, false); showErr($('#err'), err.message); }
  }
});

document.addEventListener('change', (e) => {
  if (e.target.dataset.change === 'reason') $('#why').value = e.target.value;
});

document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'login') return;
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target).entries());
  const b = e.target.querySelector('button[type=submit]');
  busy(b, true);
  try {
    S.user = (await api.post('/auth/login', { email: f.email, password: f.password })).user;
    paintWho();
    if (!ALLOWED.includes(S.user.role)) return wrongRole();
    await refresh(true);
    S.poll = setInterval(() => refresh(false), 5000);
  } catch (err) { busy(b, false); showErr($('#err'), err.message); }
});

start();
