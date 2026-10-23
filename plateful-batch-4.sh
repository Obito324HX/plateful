#!/usr/bin/env bash
# Plateful batch 4: kitchen screen and rider screen. Run from ~/plateful.
set -e
[ -d server ] && [ -d client ] || { echo "Run this from inside ~/plateful (the folder that has server/ and client/ in it)."; exit 1; }
cat > client/kitchen.html <<'PLATEFUL_EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Plateful Kitchen</title>
  <meta name="theme-color" content="#10261c">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Figtree:wght@400;500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/app.css">
  <link rel="stylesheet" href="/css/staff.css">
</head>
<body data-screen="kitchen">
  <header class="top"><div class="wrap wide">
    <a class="logo" href="/kitchen.html"><span class="logo-mark" aria-hidden="true"></span>Kitchen</a>
    <div class="top-r"><span id="live" class="live" hidden>Live</span><button class="account-btn" id="who" type="button" data-action="who">Log in</button></div>
  </div></header>
  <div class="band" aria-hidden="true"></div>
  <main id="app" tabindex="-1"></main>
  <div id="overlay"></div>
  <div id="toast" role="status" aria-live="polite"></div>
  <script type="module" src="/js/staff.js"></script>
</body>
</html>
PLATEFUL_EOF
cat > client/rider.html <<'PLATEFUL_EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Plateful Rider</title>
  <meta name="theme-color" content="#10261c">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Figtree:wght@400;500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/app.css">
  <link rel="stylesheet" href="/css/staff.css">
</head>
<body data-screen="rider">
  <header class="top"><div class="wrap wide">
    <a class="logo" href="/rider.html"><span class="logo-mark" aria-hidden="true"></span>Rider</a>
    <div class="top-r"><span id="live" class="live" hidden>Live</span><button class="account-btn" id="who" type="button" data-action="who">Log in</button></div>
  </div></header>
  <div class="band" aria-hidden="true"></div>
  <main id="app" tabindex="-1"></main>
  <div id="overlay"></div>
  <div id="toast" role="status" aria-live="polite"></div>
  <script type="module" src="/js/staff.js"></script>
</body>
</html>
PLATEFUL_EOF
cat > client/css/staff.css <<'PLATEFUL_EOF'
/* Staff screens: kitchen and rider. Bigger touch targets, built for a tablet on a counter or a phone on a bike. */
body { padding-bottom: 40px; }
.wrap.wide { max-width: 1180px; }
.top-r { display: flex; align-items: center; gap: 10px; }
.live { font-size: 13px; font-weight: 700; color: var(--leaf); background: var(--leaf-tint); padding: 4px 10px; border-radius: 999px; }
.live.stale { color: var(--chilli-dark); background: var(--chilli-tint); }

.bar-tabs { display: flex; gap: 8px; margin: 18px 0 4px; flex-wrap: wrap; align-items: center; }
.bar-tabs .tab { border: 1.5px solid var(--ink); background: transparent; border-radius: 999px; padding: 9px 18px; font-weight: 700; }
.bar-tabs .tab[aria-pressed=true] { background: var(--ink); color: #fff; }
.bar-tabs .count { display: inline-grid; place-items: center; min-width: 22px; height: 22px; padding: 0 6px; margin-left: 6px; border-radius: 999px; background: var(--maize); color: var(--ink); font-size: 13px; }
.bar-tabs .spacer { flex: 1; }
.sound { border: 0; background: none; font-weight: 600; color: var(--muted); padding: 8px; }

.lane { margin-top: 22px; }
.lane > h2 { font-size: 15px; letter-spacing: .02em; color: var(--muted); font-weight: 700; display: flex; align-items: center; gap: 8px; }
.lane > h2 b { background: var(--line); color: var(--ink); border-radius: 999px; padding: 1px 9px; font-size: 13px; }
.grid { display: grid; gap: 14px; margin-top: 10px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }

.ticket { background: var(--surface); border: 1.5px solid var(--line); border-radius: var(--radius); padding: 16px; display: flex; flex-direction: column; gap: 10px; }
.ticket.new { border-color: var(--chilli); box-shadow: 0 0 0 3px var(--chilli-tint); }
.ticket.fresh { animation: pop .5s ease-out; }
@keyframes pop { from { transform: scale(.96); background: var(--maize-tint); } }
.t-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.t-no { font-family: var(--font-display); font-weight: 800; font-size: 22px; letter-spacing: -.02em; }
.t-age { color: var(--muted); font-weight: 600; font-size: 14px; }
.t-age.late { color: var(--chilli); }
.t-tags { display: flex; gap: 6px; flex-wrap: wrap; }
.tag { font-size: 12.5px; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: var(--line); }
.tag.delivery { background: var(--ink); color: #fff; }
.tag.pickup { background: var(--maize-tint); color: var(--amber); }
.tag.courier { background: var(--chilli-tint); color: var(--chilli-dark); }
.tag.sched { background: #e6e9f6; color: #2d3a8c; }
.t-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.t-items li { display: grid; grid-template-columns: 34px 1fr; gap: 6px; font-weight: 600; }
.t-items .q { font-family: var(--font-display); font-weight: 800; color: var(--chilli); }
.t-items .o { grid-column: 2; font-weight: 400; color: var(--muted); font-size: 14px; }
.t-note { background: var(--maize-tint); border-radius: var(--radius-sm); padding: 8px 10px; font-size: 14.5px; }
.t-who { color: var(--muted); font-size: 14.5px; }
.t-who a { color: var(--ink); font-weight: 600; }
.t-actions { display: grid; gap: 8px; margin-top: auto; }
.t-actions.two { grid-template-columns: 1fr 1fr; }
.t-actions .btn { padding: 14px 16px; }
.btn.go { background: var(--leaf); }
.btn.go:hover { background: #17613a; }
.t-wait { color: var(--muted); font-weight: 600; text-align: center; padding: 8px; }

.panel { max-width: 420px; margin: 40px auto; }
.empty-lane { color: var(--muted); padding: 12px 0 4px; }
@media (max-width: 520px) { .grid { grid-template-columns: 1fr; } }
PLATEFUL_EOF
cat > client/js/staff.js <<'PLATEFUL_EOF'
import { api } from './api.js';
import { esc, money, store, fmtDateTime } from './util.js';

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
function openSheet(html) {
  $('#overlay').innerHTML = `<div class="overlay" data-action="bg"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const f = $('#overlay').querySelector('input, textarea, button:not(.x)'); if (f) f.focus();
}
const closeSheet = () => { $('#overlay').innerHTML = ''; document.body.style.overflow = ''; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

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
  const dest = o.orderType === 'delivery' ? `<div class="t-who"><b>${esc(o.zone ? o.zone.name : '')}</b> · ${esc(o.deliveryAddress || '')}${o.deliveryNotes ? `<br>${esc(o.deliveryNotes)}` : ''}</div>` : '';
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
    const mine = by('out_for_delivery'), ready = by('ready');
    body = lane('On your bike', mine) + lane('Ready to collect', ready);
    document.title = `(${ready.length}) Plateful Rider`;
  } else if (S.view === 'scheduled') {
    body = S.orders.length ? lane('Booked for later days', S.orders) : '<div class="empty-lane" style="padding:50px 0">No orders booked for later days.</div>';
  } else {
    body = lane('New', by('placed')) + lane('Accepted', by('accepted')) + lane('Cooking', by('preparing')) + lane('Ready', by('ready')) + (by('out_for_delivery').length ? lane('Out with courier', by('out_for_delivery')) : '');
    document.title = `(${by('placed').length}) Plateful Kitchen`;
  }
  const tabs = SCREEN === 'kitchen' ? `
    <div class="bar-tabs">
      <button class="tab" type="button" data-action="view" data-view="active" aria-pressed="${S.view === 'active'}">Today</button>
      <button class="tab" type="button" data-action="view" data-view="scheduled" aria-pressed="${S.view === 'scheduled'}">Booked for later</button>
      <span class="spacer"></span>
      <button class="sound" type="button" data-action="sound">${S.sound ? '🔔 Sound on' : '🔕 Sound off'}</button>
    </div>` : `<div class="bar-tabs"><span class="spacer"></span><button class="sound" type="button" data-action="sound">${S.sound ? '🔔 Sound on' : '🔕 Sound off'}</button></div>`;
  app.innerHTML = `<div class="wrap wide">${tabs}${body}</div>`;
}

function drawAges() {
  document.querySelectorAll('.t-age[data-since]').forEach((el) => {
    if (el.dataset.sched === '1') return;
    el.textContent = minutesAgo(el.dataset.since) + ' min ago';
  });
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
  if (a === 'who') {
    if (!S.user) return;
    return openSheet(`<div class="sheet-head"><h2>${esc(S.user.fullName)}</h2><button class="x" type="button" data-action="close" aria-label="Close">×</button></div>
      <p class="hint" style="margin-top:4px">${esc(S.user.role)}</p><button class="btn ghost block" style="margin-top:16px" type="button" data-action="logout">Log out</button>`);
  }
  if (a === 'logout') {
    try { await api.post('/auth/logout'); } catch (err) { /* ignore */ }
    clearInterval(S.poll); S.user = null; S.seen = null; closeSheet(); paintWho(); return loginScreen();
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
PLATEFUL_EOF

# The kitchen also needs to see courier deliveries that are out, so it can mark them delivered.
python3 - <<'PY'
p = 'server/src/services/orders.js'
s = open(p).read()
old = """    : "o.status IN ('placed','accepted','preparing','ready') AND (o.scheduled_for IS NULL OR (o.scheduled_for AT TIME ZONE 'Africa/Lusaka')::date <= $1::date)";"""
new = """    : "((o.status IN ('placed','accepted','preparing','ready') AND (o.scheduled_for IS NULL OR (o.scheduled_for AT TIME ZONE 'Africa/Lusaka')::date <= $1::date)) OR (o.status = 'out_for_delivery' AND z.delivery_type = 'courier'))";"""
if old in s:
    open(p, 'w').write(s.replace(old, new)); print('kitchen list patched')
elif new in s:
    print('kitchen list already patched')
else:
    print('WARNING: could not find the kitchen list query. Tell Claude.')
PY
cd server && node --check src/services/orders.js && echo "OK"
echo "Restart the server (Ctrl+C, then npm run dev). Kitchen: http://localhost:4000/kitchen.html  Rider: http://localhost:4000/rider.html"
