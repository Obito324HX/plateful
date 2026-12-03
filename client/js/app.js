import { api, ApiError } from './api.js';
import {
  esc, money, plural, store, uuid, todayLusaka, addDays, fmtDate, fmtDateTime, fmtTime, toMin, hhmm,
} from './util.js';

const $ = (sel) => document.querySelector(sel);
const app = $('#app');
const mapUrl = (place) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(String(place) + ', Lusaka, Zambia');

// ---------------------------------------------------------------- state
const S = {
  user: null,
  restaurant: null,
  refundRules: [],
  zones: [],
  menu: null, // { date, categories }
  date: store.get('pf.date', null),
  cart: store.get('pf.cart', []), // [{ key, itemId, name, price, qty, optionIds, optionNames }]
  checkout: store.get('pf.checkout', { type: 'delivery', zoneId: '', address: '', notes: '', note: '', slot: 'asap' }),
  poll: null,
  tick: null,
};
const saveCart = () => { store.set('pf.cart', S.cart); renderCartBar(); };
const saveCheckout = () => store.set('pf.checkout', S.checkout);
const cartCount = () => S.cart.reduce((n, l) => n + l.qty, 0);
const unitOf = (l) => l.price;
const subtotal = () => S.cart.reduce((n, l) => n + unitOf(l) * l.qty, 0);

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 2200);
}

function stopTimers() {
  clearInterval(S.poll); clearInterval(S.tick);
  S.poll = S.tick = null;
}

// ---------------------------------------------------------------- sheets
let lastFocus = null;
function openSheet(html) {
  lastFocus = document.activeElement;
  const o = $('#overlay');
  o.innerHTML = `<div class="overlay" data-action="close-sheet-bg"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const first = o.querySelector('input, select, textarea, button:not(.x)') || o.querySelector('.x');
  if (first) first.focus();
}
function closeSheet() {
  $('#overlay').innerHTML = '';
  document.body.style.overflow = '';
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#overlay').innerHTML) closeSheet(); });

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

// ---------------------------------------------------------------- data loading
async function loadBasics() {
  const [r, z] = await Promise.all([api.get('/restaurant'), api.get('/zones')]);
  S.restaurant = r.restaurant;
  S.refundRules = r.refundRules;
  S.zones = z.zones;
  try { const me = await api.get('/auth/me'); S.user = me.user; } catch (e) { S.user = null; }
  renderAccount();
}

function renderAccount() {
  const b = $('#account');
  b.textContent = S.user ? S.user.fullName.split(' ')[0] : 'Log in';
  b.setAttribute('aria-label', S.user ? `Account: ${S.user.fullName}` : 'Log in or sign up');
}

function staffHome(role) {
  return { kitchen: '/kitchen.html', rider: '/rider.html', admin: '/admin.html' }[role];
}

// ---------------------------------------------------------------- router
const routes = [
  [/^\/?$/, menuPage],
  [/^\/checkout$/, checkoutPage],
  [/^\/pay\/(\d+)$/, payPage],
  [/^\/order\/(\d+)$/, orderPage],
  [/^\/orders$/, ordersPage],
  [/^\/card-return\/(\d+)$/, cardReturnPage],
];

async function route() {
  stopTimers();
  closeSheet();
  renderCartBar();
  const path = location.hash.replace(/^#/, '') || '/';
  document.body.classList.toggle('is-menu', path === '/');
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      try { await fn(...m.slice(1)); } catch (e) { fail(e); }
      window.scrollTo(0, 0);
      return;
    }
  }
  location.hash = '#/';
}
window.addEventListener('hashchange', route);
// A picture that fails to load falls back to the coloured tile underneath.
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);

function fail(e) {
  app.innerHTML = `<div class="wrap page"><div class="empty"><h2>That did not load</h2><p>${esc(e.message || 'Something went wrong.')}</p><button class="btn" data-action="reload">Try again</button></div></div>`;
}

const needLogin = (then) => {
  if (S.user) return false;
  openAuth('login', then);
  return true;
};

// ---------------------------------------------------------------- menu page
// Real food photos come from the menu item's picture link. A plain grey plate shows while it loads or if it cannot be reached.
const PLATE = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="24" cy="24" r="15"/><circle cx="24" cy="24" r="8"/></svg>';
function tileFor(item) {
  const img = item.imageUrl ? `<img src="${esc(item.imageUrl)}" alt="${esc(item.name)}" loading="lazy" decoding="async">` : '';
  return `<div class="tile">${PLATE}${img}</div>`;
}

function dayChoices() {
  const today = todayLusaka();
  return Array.from({ length: 8 }, (_, i) => {
    const d = addDays(today, i);
    return { date: d, label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : fmtDate(d) };
  });
}


// ---- suggestions ("you may also like")
async function loadPicks() {
  try {
    const ids = [...new Set(S.cart.map((l) => l.itemId))].join(',');
    const { suggestions } = await api.get('/suggestions' + (ids ? `?cart=${ids}` : ''));
    const all = S.menu ? S.menu.categories.flatMap((c) => c.items) : [];
    return suggestions
      .map((x) => ({ ...x, item: all.find((i) => i.id === x.itemId) }))
      .filter((x) => x.item && x.item.available)
      .slice(0, 6);
  } catch (e) { return []; } // suggestions are a bonus: never block the page
}

function picksCard(x, i) {
  return `<div class="pick" data-action="open-item" data-id="${x.item.id}" role="button" tabindex="0" aria-label="${esc(x.item.name)}, ${money(x.item.price)}">
    ${tileFor(x.item, i)}<div class="pn">${esc(x.item.name)}</div><div class="pp">${money(x.item.price)}</div></div>`;
}

function picksBlock(picks) {
  if (!picks.length) return '';
  const title = picks[0].reason === 'You order this a lot' ? 'Your usual' : picks[0].reason === 'Often ordered together' ? 'Goes well with your order' : 'Popular right now';
  return `<section class="picks" aria-label="${esc(title)}"><h2>${esc(title)}</h2><div class="pick-row">${picks.map(picksCard).join('')}</div></section>`;
}

async function menuPage() {
  const today = todayLusaka();
  if (!S.date || S.date < today) S.date = today;
  app.innerHTML = `<div class="wrap"><div class="hero"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div></div>`;
  S.menu = await api.get('/menu?date=' + S.date);
  const picks = await loadPicks();
  const r = S.restaurant;
  const open = r.isOpen;
  const choices = dayChoices();

  const status = open
    ? `<span class="pill open">Open now · until ${esc(r.closingTime)}</span>`
    : `<span class="pill closed">Closed now · opens ${esc(r.openingTime)}</span>`;
  const note = (!open && S.date === today)
    ? `<p class="hint">We are closed right now, but you can still order and pick a time for later.</p>` : '';

  const cats = S.menu.categories.map((c) => `
    <section class="cat" id="cat-${c.id}">
      <h2>${esc(c.name)}</h2>
      ${c.items.map((it, i) => itemRow(it, i)).join('')}
    </section>`).join('');

  app.innerHTML = `
    <div class="wrap">
      <div class="hero">
        ${status}
        <h1>${esc(r.name)}</h1>
        <p class="sub">${esc(r.tagline || 'Fresh food, cooked when you order.')}</p>
        <div class="when-row">
          <label for="date">Ordering for</label>
          <button type="button" id="date" class="picker" data-action="pick-date" aria-haspopup="dialog"><span>${esc(dateLabel(S.date, choices))}</span>${ICON_CAL}</button>
        </div>
        ${note}
      </div>
    </div>
    <nav class="chips" aria-label="Menu sections"><div class="wrap">
      ${S.menu.categories.map((c) => `<a class="chip" href="#/" data-action="jump" data-cat="${c.id}">${esc(c.name)}</a>`).join('')}
    </div></nav>
    <div class="wrap">
      ${picksBlock(picks)}
      ${cats || '<div class="empty"><h2>No menu yet</h2><p>Please check back soon.</p></div>'}
      <footer class="foot">
        <div class="foot-card">
          <div class="foot-brand">${esc(r.name)}</div>
          <p class="foot-tag">${esc(r.tagline || 'Fresh food, cooked when you order.')}</p>
          <ul class="foot-rows">
            <li>${ICON_PIN}<a href="${esc(mapUrl(r.address || r.name))}" target="_blank" rel="noopener">${esc(r.address || 'Lusaka, Zambia')}</a></li>
            <li>${ICON_CLOCK}<span>Open daily, ${esc(r.openingTime)} to ${esc(r.closingTime)}</span></li>
            ${r.phone ? `<li>${ICON_PHONE}<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a></li>` : ''}
          </ul>
          <div class="foot-pay" aria-label="Ways to pay">
            <span class="pm mtn">MTN MoMo</span><span class="pm airtel">Airtel Money</span><span class="pm zamtel">Zamtel Kwacha</span><span class="pm">Card</span><span class="pm">Cash on pickup</span>
          </div>
          <button type="button" id="install-btn" class="btn block" data-action="install" ${typeof installEvent !== 'undefined' && installEvent ? '' : 'hidden'}>Install the app</button>
        </div>
        <p class="foot-legal">Delivery across Lusaka · Pay securely online</p>
      </footer>
    </div>`;
  renderCartBar();
}

function itemRow(it, i) {
  const flags = it.soldOut ? '<span class="flag out">Sold out</span>'
    : !it.available ? '<span class="flag out">Unavailable</span>'
    : it.lowStock ? `<span class="flag">Only ${it.portionsLeft} left</span>` : '';
  return `
    <article class="item ${it.available ? '' : 'off'}" ${it.available ? `data-action="open-item" data-id="${it.id}"` : ''}>
      ${tileFor(it, i)}
      <div>
        <h3>${esc(it.name)}</h3>
        ${it.description ? `<p class="desc">${esc(it.description)}</p>` : ''}
        <div class="meta"><span class="price">${money(it.price)}</span>${flags}</div>
      </div>
      <button class="add" type="button" aria-label="Add ${esc(it.name)}" data-action="open-item" data-id="${it.id}" ${it.available ? '' : 'disabled'}>+</button>
    </article>`;
}

function findItem(id) {
  for (const c of S.menu.categories) for (const it of c.items) if (it.id === id) return it;
  return null;
}

function openItem(id) {
  const it = findItem(id);
  if (!it || !it.available) return;
  const opts = it.options.map((o) => `
    <label class="opt"><input type="checkbox" name="opt" value="${o.id}" data-extra="${o.extraPrice}">
      <span>${esc(o.name)}</span><span>${o.extraPrice ? '+' + money(o.extraPrice) : 'Free'}</span></label>`).join('');
  openSheet(`
    <div class="bleed">${tileFor(it)}<button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <div class="sheet-head"><h2>${esc(it.name)}</h2><span class="price">${money(it.price)}</span></div>
    ${it.description ? `<p class="hint" style="margin-top:6px">${esc(it.description)}</p>` : ''}
    ${it.options.length ? `<div style="margin-top:14px"><div class="label" style="font-weight:700">Extras</div>${opts}</div>` : ''}
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:18px">
      <span class="label" style="font-weight:700">How many</span>
      <div class="stepper"><button type="button" data-action="sheet-qty" data-d="-1" aria-label="Fewer">−</button><output id="sq">1</output><button type="button" data-action="sheet-qty" data-d="1" aria-label="More">+</button></div>
    </div>
    <button class="btn block" style="margin-top:20px" type="button" data-action="add-to-cart" data-id="${it.id}"><span id="sheet-total">Add · ${money(it.price)}</span></button>`);
}

function sheetTotal(id) {
  const it = findItem(id);
  const extra = [...document.querySelectorAll('#overlay input[name=opt]:checked')].reduce((n, c) => n + Number(c.dataset.extra), 0);
  const q = Number($('#sq').textContent);
  $('#sheet-total').textContent = `Add · ${money((it.price + extra) * q)}`;
}

function addToCart(id) {
  const it = findItem(id);
  const checked = [...document.querySelectorAll('#overlay input[name=opt]:checked')].map((c) => Number(c.value)).sort((a, b) => a - b);
  const chosen = it.options.filter((o) => checked.includes(o.id));
  const qty = Number($('#sq').textContent);
  const price = it.price + chosen.reduce((n, o) => n + o.extraPrice, 0);
  const key = `${id}:${checked.join(',')}`;
  const line = S.cart.find((l) => l.key === key);
  if (line) line.qty = Math.min(20, line.qty + qty);
  else S.cart.push({ key, itemId: id, name: it.name, price, qty, optionIds: checked, optionNames: chosen.map((o) => o.name) });
  saveCart();
  closeSheet();
  toast(`${it.name} added`);
}

function renderCartBar() {
  const el = $('#cartbar');
  const onMenu = !location.hash || location.hash === '#/' || location.hash === '#';
  if (!cartCount() || !onMenu) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="cartbar"><button class="cartbar-inner" type="button" data-action="go-checkout">
    <span>${plural(cartCount(), 'item')} · <strong>${money(subtotal())}</strong></span><span class="go">View order</span></button></div>`;
}

// ---------------------------------------------------------------- calendar and time pickers
const ICON_CAL = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M8 3v4M16 3v4M3.5 10h17"/></svg>';
const ICON_CLOCK = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const ICON_PIN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';
const ICON_PHONE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/></svg>';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function dateLabel(date, choices) {
  const l = (choices.find((c) => c.date === date) || {}).label;
  return l && l !== fmtDate(date) ? `${l} · ${fmtDate(date)}` : fmtDate(date);
}

function slotLabel(slot, date, isToday) {
  if (slot === 'asap') return 'As soon as possible';
  if (!slot) return 'Choose a time';
  return `${isToday ? 'Today' : fmtDate(date)} at ${slot.slice(11, 16)}`;
}

function calendarHtml() {
  const today = todayLusaka(), last = addDays(today, 7);
  const { y, m } = S.cal;
  const first = new Date(Date.UTC(y, m, 1));
  const lead = (first.getUTCDay() + 6) % 7; // week starts on Monday
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const pad2 = (n) => String(n).padStart(2, '0');
  const cells = Array.from({ length: lead }, () => '<span></span>');
  for (let d = 1; d <= days; d++) {
    const iso = `${y}-${pad2(m + 1)}-${pad2(d)}`;
    const ok = iso >= today && iso <= last;
    cells.push(`<button type="button" class="day${iso === S.date ? ' sel' : ''}${iso === today ? ' today' : ''}" data-action="cal-day" data-date="${iso}" ${ok ? '' : 'disabled'} aria-label="${esc(fmtDate(iso))}" ${iso === S.date ? 'aria-pressed="true"' : ''}>${d}</button>`);
  }
  const prevOk = `${y}-${pad2(m + 1)}-01` > today;
  const nextOk = new Date(Date.UTC(y, m + 1, 1)).toISOString().slice(0, 10) <= last;
  return `
    <div class="sheet-head"><h2>Pick a day</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <div class="cal-nav"><button type="button" class="x" data-action="cal-nav" data-d="-1" ${prevOk ? '' : 'disabled'} aria-label="Previous month">‹</button>
      <strong>${MONTHS[m]} ${y}</strong>
      <button type="button" class="x" data-action="cal-nav" data-d="1" ${nextOk ? '' : 'disabled'} aria-label="Next month">›</button></div>
    <div class="cal">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<b>${d}</b>`).join('')}${cells.join('')}</div>
    <p class="hint" style="margin-top:12px">You can order up to 7 days ahead.</p>`;
}

function openCalendar() {
  const [y, m] = (S.date || todayLusaka()).split('-').map(Number);
  S.cal = { y, m: m - 1 };
  openSheet(calendarHtml());
}

function timesHtml() {
  const r = S.restaurant, c = S.checkout, date = S.date || todayLusaka();
  const isToday = date === todayLusaka();
  const slots = slotOptions(date);
  const groups = [['Morning', (h) => h < 12], ['Afternoon', (h) => h >= 12 && h < 17], ['Evening', (h) => h >= 17]];
  const block = groups.map(([name, test]) => {
    const list = slots.filter((x) => test(Number(x.label.slice(0, 2))));
    return list.length ? `<h3 class="tgroup">${name}</h3><div class="times">${list.map((x) => `<button type="button" class="tm${c.slot === x.iso ? ' sel' : ''}" data-action="time-pick" data-iso="${x.iso}">${x.label}</button>`).join('')}</div>` : '';
  }).join('');
  const asap = isToday && r.isOpen ? `<button type="button" class="tm wide${c.slot === 'asap' ? ' sel' : ''}" data-action="time-pick" data-iso="asap">As soon as possible</button>` : '';
  return `
    <div class="sheet-head"><h2>Pick a time</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <p class="hint" style="margin:4px 0 12px">${isToday ? 'Today' : esc(fmtDate(date))}</p>
    ${asap}${block}`;
}

function openTimes() { openSheet(timesHtml()); }

// ---------------------------------------------------------------- checkout
function slotOptions(date) {
  const r = S.restaurant;
  const open = toMin(r.openingTime), close = toMin(r.closingTime), step = r.slotMinutes;
  const now = new Date();
  const out = [];
  for (let m = open; m + step <= close; m += step) {
    const iso = `${date}T${hhmm(m)}:00+02:00`;
    if (Date.parse(iso) - now.getTime() >= 35 * 60000) out.push({ iso, label: hhmm(m) });
  }
  return out;
}

async function checkoutPage() {
  if (!cartCount()) { location.hash = '#/'; return; }
  if (!S.menu || S.menu.date !== (S.date || todayLusaka())) { try { S.menu = await api.get('/menu?date=' + (S.date || todayLusaka())); } catch (e) { /* picks are optional */ } }
  const picks = (await loadPicks()).filter((x) => !S.cart.some((l) => l.itemId === x.item.id)).slice(0, 4);
  const r = S.restaurant;
  const c = S.checkout;
  const date = S.date || todayLusaka();
  const isToday = date === todayLusaka();
  const slots = slotOptions(date);
  const canAsap = isToday && r.isOpen;
  if (!canAsap && c.slot === 'asap') c.slot = slots[0] ? slots[0].iso : '';
  if (c.slot !== 'asap' && !slots.some((s) => s.iso === c.slot)) c.slot = canAsap ? 'asap' : (slots[0] ? slots[0].iso : '');
  const zone = S.zones.find((z) => String(z.id) === String(c.zoneId));
  const fee = c.type === 'delivery' && zone ? zone.fee : 0;
  const sub = subtotal();
  const total = sub + fee;
  const below = c.type === 'delivery' && sub < r.minDeliveryOrder;

  const lines = S.cart.map((l, i) => `
    <div class="line-item">
      <div><div class="nm">${esc(l.name)}</div>${l.optionNames.length ? `<div class="opts">${esc(l.optionNames.join(', '))}</div>` : ''}</div>
      <div class="price">${money(unitOf(l) * l.qty)}</div>
      <div><div class="stepper"><button type="button" data-action="line-qty" data-i="${i}" data-d="-1" aria-label="Fewer ${esc(l.name)}">−</button><output>${l.qty}</output><button type="button" data-action="line-qty" data-i="${i}" data-d="1" aria-label="More ${esc(l.name)}">+</button></div></div>
    </div>`).join('');

  const when = slots.length || canAsap ? `
    <button type="button" id="slot" class="picker" data-action="pick-time" aria-haspopup="dialog"><span id="slot-label">${esc(slotLabel(c.slot, date, isToday))}</span>${ICON_CLOCK}</button>` : `<p class="alert warn">No time slots are left for ${isToday ? 'today' : esc(fmtDate(date))}. <a href="#/" data-action="back-menu">Choose another day</a>.</p>`;

  app.innerHTML = `
    <div class="wrap page">
      <a class="back" href="#/">← Menu</a>
      <h1>Your order</h1>
      <div class="block-box">${lines}</div>

      ${picks.length ? `<div class="block-box"><h2>Goes well with your order</h2>${picks.map((x) => `<div class="line-item"><div><div class="nm">${esc(x.item.name)}</div><div class="opts">${esc(x.reason)}</div></div><div class="price">${money(x.item.price)}</div><div><button class="btn ghost" type="button" style="padding:7px 16px" data-action="quick-add" data-id="${x.item.id}">Add</button></div></div>`).join('')}</div>` : ''}

      <div class="block-box">
        <h2>Delivery or pickup</h2>
        <div class="seg" style="margin-top:10px" role="radiogroup">
          <label><input type="radio" name="type" value="delivery" data-change="type" ${c.type === 'delivery' ? 'checked' : ''}><span>Delivery</span></label>
          <label><input type="radio" name="type" value="pickup" data-change="type" ${c.type === 'pickup' ? 'checked' : ''}><span>Pickup</span></label>
        </div>
        ${c.type === 'delivery' ? `
          <div class="field"><label for="zone">Area</label>
            <select id="zone" data-change="zone"><option value="">Choose your area</option>
              ${S.zones.map((z) => `<option value="${z.id}" ${String(z.id) === String(c.zoneId) ? 'selected' : ''}>${esc(z.name)} · ${money(z.fee)}</option>`).join('')}
            </select>
            ${zone && zone.description ? `<span class="hint">${esc(zone.description)}</span>` : ''}
            ${zone && zone.deliveryType === 'courier' ? `<span class="hint">This area is delivered by courier. The kitchen books it once your order is ready.</span>` : ''}
          </div>
          <div class="field"><label for="addr">Delivery address</label>
            <input id="addr" type="text" maxlength="300" autocomplete="street-address" placeholder="House number, street, area" value="${esc(c.address)}" data-input="address"></div>
          <div class="field"><label for="dn">Directions for the rider <span class="hint">(optional)</span></label>
            <input id="dn" type="text" maxlength="300" placeholder="Landmark, gate colour, who to ask for" value="${esc(c.notes)}" data-input="notes"></div>
        ` : `<p class="hint" style="margin-top:10px">Collect from <a href="${esc(mapUrl(r.address || r.name))}" target="_blank" rel="noopener">${esc(r.address || 'the restaurant')}</a>. You can pay with mobile money or cash when you collect.</p>`}
      </div>

      <div class="block-box">
        <h2>When</h2>
        <div class="field" style="margin-top:8px">${when}</div>
        <div class="field"><label for="note">Note for the kitchen <span class="hint">(optional)</span></label>
          <input id="note" type="text" maxlength="300" placeholder="Allergies, less spicy, and so on" value="${esc(c.note)}" data-input="note"></div>
      </div>

      <div class="block-box">
        <div class="totals">
          <div><span>Food</span><span>${money(sub)}</span></div>
          <div><span>Delivery</span><span>${c.type === 'delivery' ? (zone ? money(fee) : 'Choose area') : 'Pickup'}</span></div>
          <div class="grand"><span>Total</span><span>${money(total)}</span></div>
        </div>
        ${below ? `<p class="alert warn">Delivery orders start at ${money(r.minDeliveryOrder)}. Add ${money(r.minDeliveryOrder - sub)} more, or choose pickup.</p>` : ''}
        <div id="co-error"></div>
        <button class="btn block" style="margin-top:16px" type="button" data-action="place-order" ${below || (!slots.length && !canAsap) ? 'disabled' : ''}>Continue to payment</button>
        <p class="hint" style="margin-top:10px">You pay on the next screen. Delivery orders go to the kitchen only after payment is confirmed.</p>
      </div>
    </div>`;
  renderCartBar();
}

async function placeOrder(btn) {
  if (needLogin('checkout')) return;
  const c = S.checkout;
  const err = $('#co-error');
  err.innerHTML = '';
  if (c.type === 'delivery') {
    if (!c.zoneId) return showErr(err, 'Choose your delivery area.');
    if (!c.address.trim()) return showErr(err, 'Enter your delivery address.');
  }
  const body = {
    order_type: c.type,
    items: S.cart.map((l) => ({ item_id: l.itemId, quantity: l.qty, option_ids: l.optionIds })),
  };
  if (c.type === 'delivery') {
    body.zone_id = Number(c.zoneId);
    body.delivery_address = c.address.trim();
    if (c.notes.trim()) body.delivery_notes = c.notes.trim();
  }
  if (c.note.trim()) body.customer_note = c.note.trim();
  if (c.slot && c.slot !== 'asap') body.scheduled_for = c.slot;

  busy(btn, true);
  try {
    const { order } = await api.post('/orders', body);
    S.cart = []; saveCart();
    location.hash = `#/pay/${order.id}`;
  } catch (e) {
    busy(btn, false);
    showErr(err, e.message);
    if (e.status === 401) { S.user = null; renderAccount(); openAuth('login', 'checkout'); }
  }
}

const showErr = (el, msg) => { el.innerHTML = `<p class="alert error" role="alert">${esc(msg)}</p>`; };
function busy(btn, on) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Please wait'; }
  else { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }
}

// ---------------------------------------------------------------- payment
const METHODS = [
  { id: 'mtn', name: 'MTN Mobile Money', cls: 'mtn', mark: 'MTN', phone: true },
  { id: 'airtel', name: 'Airtel Money', cls: 'airtel', mark: 'A', phone: true },
  { id: 'zamtel', name: 'Zamtel Kwacha', cls: 'zamtel', mark: 'Z', phone: true },
  { id: 'card', name: 'Card', cls: 'card', mark: '▭', sub: 'Visa or Mastercard, on a secure Stripe page' },
  { id: 'cash', name: 'Cash on pickup', cls: 'cash', mark: 'K', pickupOnly: true, sub: 'Pay when you collect' },
];

async function payPage(id) {
  if (needLogin('orders')) { app.innerHTML = ''; return; }
  const { order } = await api.get('/orders/' + id);
  if (order.status !== 'pending_payment') { location.hash = `#/order/${order.id}`; return; }
  const pick = store.get('pf.method', 'mtn');
  const cardOn = !!S.restaurant.cardEnabled;
  const methods = METHODS.filter((m) => !m.pickupOnly || order.orderType === 'pickup').map((m) => (m.id === 'card' && !cardOn ? { ...m, soon: true, sub: 'Visa or Mastercard. Coming soon.' } : m));
  const chosen = methods.find((m) => m.id === pick && !m.soon) || methods[0];
  const savedPhone = store.get('pf.phone', S.user && S.user.phone || '');
  const rules = S.refundRules;

  app.innerHTML = `
    <div class="wrap page">
      <a class="back" href="#/orders">← My orders</a>
      <h1>Pay for ${esc(order.orderNo)}</h1>
      <p class="hint" style="margin-top:6px">Your food is reserved for <span class="countdown" id="cd"></span>. After that the order is cancelled and the food goes back on sale.</p>

      <div class="block-box">
        <div class="totals">
          ${order.items.map((i) => `<div><span>${i.quantity} × ${esc(i.name)}</span><span>${money(i.lineTotal)}</span></div>`).join('')}
          ${order.deliveryFee ? `<div><span>Delivery</span><span>${money(order.deliveryFee)}</span></div>` : ''}
          <div class="grand"><span>To pay</span><span>${money(order.total)}</span></div>
        </div>
        ${order.scheduledFor ? `<p class="hint" style="margin-top:8px">Scheduled for ${esc(fmtDateTime(order.scheduledFor))}</p>` : ''}
      </div>

      <div class="block-box">
        <h2>Payment method</h2>
        <div class="methods" role="radiogroup">
          ${methods.map((m) => `
            <label class="method"><input type="radio" name="method" value="${m.id}" data-change="method" ${m.id === chosen.id ? 'checked' : ''} ${m.soon ? 'disabled' : ''}>
              <span class="card"><span class="dot ${m.cls}" aria-hidden="true">${m.mark}</span><span>${m.name}${m.sub ? `<small>${m.sub}</small>` : ''}</span></span></label>`).join('')}
        </div>
        <div id="phone-box" class="field" ${chosen.phone ? '' : 'hidden'}>
          <label for="msisdn">Mobile money number</label>
          <input id="msisdn" type="tel" inputmode="tel" autocomplete="tel" placeholder="0971234567" value="${esc(savedPhone)}">
          <span class="hint">You will get a prompt on this phone to enter your PIN.</span>
        </div>
        <div id="pay-error"></div>
        <button class="btn block" style="margin-top:16px" type="button" data-action="pay" data-id="${order.id}">Pay ${money(order.total)}</button>
        <button class="btn quiet block" style="margin-top:6px" type="button" data-action="cancel-open" data-id="${order.id}">Cancel this order</button>
      </div>

      <details class="demo"><summary>Demo mode: test numbers</summary>
        <p class="hint" style="margin-top:6px">Payments here are simulated. No real money moves.</p>
        <ul><li>Any number works and succeeds</li><li>Ending <b>0000</b>: not enough money</li><li>Ending <b>1111</b>: wrong PIN</li><li>Ending <b>9999</b>: no response from the network</li></ul>
        <p class="hint" style="margin-top:8px">Card (Stripe test mode): use <b>4242 4242 4242 4242</b>, any future date and any 3 digits. The declined test card is <b>4000 0000 0000 0002</b>.</p>
      </details>

      <div class="block-box"><h2>If you cancel later</h2>
        <ul class="rules">${rules.map((r) => `<li><span>${esc(r.label)}</span><b>${r.refundPercent}% back</b></li>`).join('')}</ul></div>
    </div>`;

  const cd = $('#cd');
  const end = new Date(order.paymentDeadline).getTime();
  const tick = () => {
    const left = Math.max(0, Math.round((end - Date.now()) / 1000));
    cd.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (!left) { stopTimers(); location.hash = `#/order/${order.id}`; }
  };
  tick();
  S.tick = setInterval(tick, 1000);
}

async function pay(btn, id) {
  const method = (document.querySelector('input[name=method]:checked') || {}).value;
  const err = $('#pay-error');
  err.innerHTML = '';
  const m = METHODS.find((x) => x.id === method);
  const body = { method };
  if (m.phone) {
    const phone = $('#msisdn').value.trim();
    if (!phone) return showErr(err, 'Enter your mobile money number.');
    body.msisdn = phone;
    store.set('pf.phone', phone);
  }
  store.set('pf.method', method);
  const keyName = `pf.idem.${id}.${method}`;
  body.idempotency_key = store.get(keyName, null) || uuid();
  store.set(keyName, body.idempotency_key);
  busy(btn, true);
  try {
    const res = await api.post(`/orders/${id}/pay`, body);
    if (res.redirectUrl) { location.href = res.redirectUrl; return; } // card: continue on Stripe's page
    toast('Payment received');
    location.hash = `#/order/${id}`;
  } catch (e) {
    busy(btn, false);
    store.remove(keyName); // a failed try can be repeated with a fresh key
    showErr(err, e.message);
    if (e.status === 409 || e.status === 404) setTimeout(() => { location.hash = `#/order/${id}`; }, 1500);
  }
}

// Where Stripe sends the customer back to. We ask the server to check with Stripe, then show the order.
async function cardReturnPage(id) {
  app.innerHTML = '<div class="wrap page"><div class="empty"><h2>Confirming your payment…</h2><p>This takes a moment. Please do not close this page.</p></div></div>';
  try {
    const { order } = await api.post(`/orders/${id}/card/confirm`, {});
    if (order.status === 'pending_payment') {
      app.innerHTML = `<div class="wrap page"><div class="empty"><h2>Payment not completed</h2><p>We have not received your card payment. You can try again while the order is still held.</p><a class="btn" href="#/pay/${id}">Back to payment</a></div></div>`;
      return;
    }
    toast(order.status === 'cancelled' ? 'This order had expired and was refunded' : 'Payment received');
    location.hash = `#/order/${id}`;
  } catch (e) {
    app.innerHTML = `<div class="wrap page"><div class="empty"><h2>We could not confirm it yet</h2><p>${esc(e.message)}</p><a class="btn" href="#/order/${id}">See my order</a></div></div>`;
  }
}

// ---------------------------------------------------------------- order tracking
const STEPS = {
  delivery: [['placed', 'Order received'], ['accepted', 'Accepted'], ['preparing', 'Being cooked'], ['ready', 'Ready'], ['out_for_delivery', 'On the way'], ['awaiting_confirmation', 'Confirm you got it'], ['delivered', 'Delivered']],
  pickup: [['placed', 'Order received'], ['accepted', 'Accepted'], ['preparing', 'Being cooked'], ['ready', 'Ready to collect'], ['collected', 'Collected']],
};
const HEADLINE = {
  pending_payment: 'Waiting for payment',
  placed: 'Order received', accepted: 'Accepted', preparing: 'Cooking now', ready: 'Ready',
  out_for_delivery: 'On the way', delivered: 'Delivered', collected: 'Collected',
  cancelled: 'Cancelled', failed_delivery: 'Delivery failed',
  awaiting_confirmation: 'Did you get your order?', disputed: 'Problem reported',
};
const ACTIVE = ['pending_payment', 'placed', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'awaiting_confirmation', 'disputed'];
const CANCELLABLE = ['pending_payment', 'placed', 'accepted', 'preparing'];

function badgeFor(status) {
  const cls = status === 'delivered' || status === 'collected' ? 'good' : status === 'cancelled' || status === 'failed_delivery' || status === 'disputed' ? 'bad' : 'live';
  return `<span class="badge ${cls}">${esc(HEADLINE[status] || status)}</span>`;
}

function stageRule(status) {
  return S.refundRules.find((r) => r.stage === status) || null;
}

async function orderPage(id) {
  if (needLogin('orders')) { app.innerHTML = ''; return; }
  await drawOrder(id, true);
  S.poll = setInterval(async () => {
    try { await drawOrder(id, false); } catch (e) { /* keep the last picture; try again next time */ }
  }, 5000);
}

async function drawOrder(id, first) {
  const { order: o } = await api.get('/orders/' + id);
  if (o.status === 'pending_payment' && first) { location.hash = `#/pay/${o.id}`; return; }
  if (!ACTIVE.includes(o.status)) { clearInterval(S.poll); S.poll = null; }
  if (!first && app.dataset.sig === sig(o)) return;
  app.dataset.sig = sig(o);

  const steps = STEPS[o.orderType];
  const viewStatus = o.status === 'disputed' ? 'awaiting_confirmation' : o.status;
  const idx = steps.findIndex(([k]) => k === viewStatus);
  const bad = o.status === 'cancelled' || o.status === 'failed_delivery';
  const eta = o.scheduledFor ? `Scheduled for ${fmtDateTime(o.scheduledFor)}`
    : o.estimatedReadyAt && ['placed', 'accepted', 'preparing'].includes(o.status) ? `Ready around ${fmtTime(o.estimatedReadyAt)}`
    : o.status === 'ready' ? (o.orderType === 'pickup' ? 'Come and collect it' : 'Waiting for a rider')
    : o.status === 'out_for_delivery' ? 'Your rider is on the way'
    : o.status === 'awaiting_confirmation' ? 'The rider says it has been delivered'
    : o.status === 'disputed' ? 'The restaurant will contact you shortly' : '';
  const bar = bad ? '' : `<div class="bar" aria-hidden="true">${steps.map(([k], i) => `<i class="${i < idx ? 'done' : i === idx ? (idx === steps.length - 1 ? 'done' : 'now') : ''}"></i>`).join('')}</div>`;

  const past = new Set(o.history.map((h) => h.status));
  const timeline = bad ? '' : `<ul class="timeline">${steps.map(([k, label], i) => {
    const h = o.history.find((x) => x.status === k);
    const st = i < idx || (i === idx && idx === steps.length - 1) ? 'done' : i === idx ? 'now' : (past.has(k) ? 'done' : '');
    return `<li class="${st}"><span>${label}</span><time>${h ? fmtTime(h.at) : ''}</time></li>`;
  }).join('')}</ul>`;

  const refund = o.refund ? `<div class="alert ok">Refund of <b>${money(o.refund.refundAmount)}</b> sent to ${esc(o.payment && o.payment.phone || 'your payment method')}.${o.refund.heldAmount ? ` ${money(o.refund.heldAmount)} was kept to cover food already prepared.` : ''}</div>` : '';
  const why = o.status === 'cancelled' && o.cancelReason ? `<p style="margin-top:8px">${esc(o.cancelReason)}</p>` : '';
  const rule = stageRule(o.status);
  const canCancel = CANCELLABLE.includes(o.status);

  app.innerHTML = `
    <div class="wrap page">
      <a class="back" href="#/orders">← My orders</a>
      <div class="track ${bad ? 'bad' : ''}">
        <div class="no">${esc(o.orderNo)} · ${o.orderType === 'delivery' ? 'Delivery' : 'Pickup'}</div>
        <h1>${esc(HEADLINE[o.status] || o.status)}</h1>
        ${eta ? `<div class="eta">${esc(eta)}</div>` : ''}${why}
        ${bar}
      </div>
      ${refund}
      ${confirmBox(o)}
      ${o.status === 'out_for_delivery' && o.orderType === 'delivery' && !(o.zone && o.zone.type === 'courier') ? '<div class="block-box"><h2>Follow your rider</h2><div id="trackmap" style="margin-top:10px"></div></div>' : ''}
      ${timeline ? `<div class="block-box"><h2>Progress</h2>${timeline}</div>` : ''}
      <div class="block-box"><h2>Your food</h2>
        <div class="totals" style="margin-top:8px">
          ${o.items.map((i) => `<div><span>${i.quantity} × ${esc(i.name)}${i.options && i.options.length ? `<br><span class="hint">${esc(i.options.map((x) => x.name || x).join(', '))}</span>` : ''}</span><span>${money(i.lineTotal)}</span></div>`).join('')}
          ${o.deliveryFee ? `<div><span>Delivery${o.zone ? ' · ' + esc(o.zone.name) : ''}</span><span>${money(o.deliveryFee)}</span></div>` : ''}
          <div class="grand"><span>Total</span><span>${money(o.total)}</span></div>
        </div>
        ${o.payment ? `<p class="hint" style="margin-top:10px">Paid with ${esc(String(o.payment.method).toUpperCase())}${o.payment.reference ? ' · ref ' + esc(o.payment.reference) : ''}</p>` : ''}
        ${o.deliveryAddress ? `<p class="hint" style="margin-top:6px">To: ${esc(o.deliveryAddress)} · <a href="${esc(mapUrl(o.deliveryAddress))}" target="_blank" rel="noopener">View on map</a></p>` : ''}
      </div>
      ${canCancel ? `<div class="block-box"><h2>Need to cancel?</h2>
        <p class="hint" style="margin-top:4px">${rule ? `If you cancel now you get <b>${rule.refundPercent}%</b> back.` : 'You have not paid yet, so nothing is charged.'}</p>
        <button class="btn ghost block" style="margin-top:12px" type="button" data-action="cancel-open" data-id="${o.id}" data-pct="${rule ? rule.refundPercent : ''}">Cancel order</button></div>` : ''}
      ${!ACTIVE.includes(o.status) ? `<div style="margin-top:18px"><a class="btn block" href="#/">Order again</a></div>` : ''}
    </div>`;
  trackIfOnTheWay(o);
}
const sig = (o) => [o.status, o.estimatedReadyAt, o.history.length, o.refund && o.refund.refundAmount].join('|');

// ---------------------------------------------------------------- following the rider
async function trackIfOnTheWay(o) {
  if (o.status !== 'out_for_delivery' || o.orderType !== 'delivery' || (o.zone && o.zone.type === 'courier')) return;
  const box = document.getElementById('trackmap');
  if (!box) return;
  try {
    const { startTracking } = await import('./trackmap.js');
    startTracking(box, o.id);
  } catch (e) { box.textContent = 'The map could not load.'; }
}

// ---------------------------------------------------------------- confirming a delivery
function confirmBox(o) {
  if (o.status === 'awaiting_confirmation') {
    return `<div class="block-box"><h2>Did you get your order?</h2>
      <p class="hint" style="margin-top:4px">Your rider says it was delivered. Please tell us.${o.autoConfirmAt ? ` If we hear nothing, we will mark it as received at ${esc(fmtTime(o.autoConfirmAt))}.` : ''}</p>
      <div style="display:grid;gap:10px;margin-top:14px">
        <button class="btn block" type="button" data-action="deliv-yes" data-id="${o.id}">Yes, I received it</button>
        <button class="btn ghost block" type="button" data-action="deliv-problem" data-id="${o.id}" data-kind="not_received">I have not received it</button>
        <button class="btn ghost block" type="button" data-action="deliv-problem" data-id="${o.id}" data-kind="wrong_order">This is the wrong order</button>
      </div></div>`;
  }
  if (o.status === 'disputed') {
    return `<div class="alert error" role="status"><b>Problem reported.</b> ${esc(o.disputeReason || '')}<br>The restaurant has been told and will contact you.</div>`;
  }
  return '';
}

async function confirmReceived(btn, id) {
  busy(btn, true);
  try {
    await api.post(`/orders/${id}/confirm-delivery`, {});
    toast('Thank you. Enjoy your meal!');
    await drawOrder(Number(id), false);
  } catch (e) { busy(btn, false); toast(e.message); }
}

function openProblem(id, kind) {
  const title = kind === 'wrong_order' ? 'Wrong order' : 'Order not received';
  openSheet(`
    <div class="sheet-head"><h2>${title}</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <p class="hint" style="margin-top:6px">Tell us what happened. The restaurant will be told straight away.</p>
    <div class="field"><label for="pb-note">What happened? (optional)</label><input id="pb-note" type="text" maxlength="180"></div>
    <div id="pb-error"></div>
    <button class="btn block" style="margin-top:16px" type="button" data-action="deliv-send" data-id="${id}" data-kind="${kind}">Send</button>`);
}

async function sendProblem(btn, id, kind) {
  const note = ($('#pb-note').value || '').trim();
  busy(btn, true);
  try {
    await api.post(`/orders/${id}/report-problem`, { problem: kind, note: note || undefined });
    closeSheet();
    toast('Reported. The restaurant will contact you.');
    await drawOrder(Number(id), false);
  } catch (e) { busy(btn, false); showErr($('#pb-error'), e.message); }
}

function openCancel(id, pct) {
  openSheet(`
    <div class="sheet-head"><h2>Cancel this order?</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <p style="margin-top:10px">${pct !== '' && pct !== undefined ? `You will get <b>${pct}%</b> of your payment back.` : 'This cannot be undone.'}</p>
    <div id="cx-error"></div>
    <button class="btn block" style="margin-top:18px" type="button" data-action="cancel-confirm" data-id="${id}">Yes, cancel it</button>
    <button class="btn quiet block" style="margin-top:6px" type="button" data-action="close-sheet">Keep my order</button>`);
}

async function cancelOrder(btn, id) {
  busy(btn, true);
  try {
    await api.post(`/orders/${id}/cancel`, { reason: 'Cancelled by customer' });
    closeSheet();
    toast('Order cancelled');
    location.hash = `#/order/${id}`;
    if (location.hash === `#/order/${id}`) route();
  } catch (e) {
    busy(btn, false);
    showErr($('#cx-error'), e.message);
  }
}

// ---------------------------------------------------------------- order history
async function ordersPage() {
  if (needLogin('orders')) { app.innerHTML = '<div class="wrap page"><div class="empty"><h2>Log in to see your orders</h2></div></div>'; return; }
  const { orders } = await api.get('/orders');
  const rows = orders.map((o) => `
    <a class="order-row" href="#/${o.status === 'pending_payment' ? 'pay' : 'order'}/${o.id}">
      <div><div class="no">${esc(o.orderNo)}</div>
        <div class="sub">${esc(fmtDateTime(o.createdAt))} · ${plural(o.items.reduce((n, i) => n + i.quantity, 0), 'item')}</div></div>
      <div class="end"><div class="price">${money(o.total)}</div>${badgeFor(o.status)}</div>
    </a>`).join('');
  app.innerHTML = `<div class="wrap page"><h1>My orders</h1>
    ${orders.length ? `<div class="block-box" style="padding-top:4px;padding-bottom:4px">${rows}</div>`
      : `<div class="empty"><h2>No orders yet</h2><p>Your orders will show up here.</p><a class="btn" href="#/">See the menu</a></div>`}</div>`;
}

// ---------------------------------------------------------------- sign in / sign up / account
function openAuth(mode = 'login', then = null) {
  const login = mode === 'login';
  openSheet(`
    <div class="sheet-head"><h2>${login ? 'Welcome back' : 'Create your account'}</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-selected="${login}" data-action="auth-tab" data-mode="login" data-then="${then || ''}">Log in</button>
      <button type="button" role="tab" aria-selected="${!login}" data-action="auth-tab" data-mode="register" data-then="${then || ''}">Sign up</button>
    </div>
    <form id="auth-form" data-then="${then || ''}" data-mode="${mode}" novalidate>
      ${login ? '' : `<div class="field"><label for="fn">Full name</label><input id="fn" name="full_name" type="text" autocomplete="name" required></div>`}
      <div class="field"><label for="em">Email</label><input id="em" name="email" type="email" autocomplete="email" required></div>
      ${login ? '' : `<div class="field"><label for="ph">Phone</label><input id="ph" name="phone" type="tel" autocomplete="tel"></div>`}
      <div class="field"><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="${login ? 'current-password' : 'new-password'}" required>
        ${login ? '' : '<span class="hint">At least 8 characters, with letters and numbers.</span>'}</div>
      <div id="auth-error"></div>
      <button class="btn block" style="margin-top:18px" type="submit">${login ? 'Log in' : 'Create account'}</button>
    </form>`);
}

async function submitAuth(form) {
  const mode = form.dataset.mode, then = form.dataset.then;
  const data = Object.fromEntries(new FormData(form).entries());
  const btn = form.querySelector('button[type=submit]');
  const err = $('#auth-error');
  err.innerHTML = '';
  busy(btn, true);
  try {
    const body = mode === 'login'
      ? { email: data.email, password: data.password }
      : { full_name: data.full_name, email: data.email, phone: data.phone || undefined, password: data.password };
    if (mode === 'register') await api.post('/auth/register', body);
    const res = await api.post('/auth/login', { email: data.email, password: data.password });
    S.user = res.user;
    renderAccount();
    closeSheet();
    if (S.user.role !== 'customer') {
      openSheet(`<div class="sheet-head"><h2>Hello ${esc(S.user.fullName.split(' ')[0])}</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
        <p style="margin-top:10px">This is a staff account.</p><a class="btn block" style="margin-top:16px" href="${staffHome(S.user.role)}">Open the ${esc(S.user.role)} screen</a>`);
      return;
    }
    toast('You are logged in');
    if (then === 'checkout') location.hash = '#/checkout';
    else route();
  } catch (e) {
    busy(btn, false);
    const detail = e.data && e.data.details ? ' ' + Object.values(e.data.details).flat().join(' ') : '';
    showErr(err, e.message + detail);
  }
}

function openAccount() {
  if (!S.user) return openAuth('login');
  const staff = S.user.role !== 'customer';
  openSheet(`
    <div class="sheet-head"><h2>${esc(S.user.fullName)}</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
    <p class="hint" style="margin-top:4px">${esc(S.user.email)}</p>
    <div style="display:grid;gap:10px;margin-top:18px">
      ${staff ? `<a class="btn block" href="${staffHome(S.user.role)}">Open the ${esc(S.user.role)} screen</a>` : '<a class="btn block" href="#/orders" data-action="go-orders">My orders</a>'}
      <button class="btn ghost block" type="button" data-action="logout">Log out</button>
    </div>`);
}

async function logout() {
  try { await api.post('/auth/logout'); } catch (e) { /* ignore */ }
  S.user = null; S.cart = []; saveCart(); if (S.poll) { clearInterval(S.poll); S.poll = null; }
  renderAccount(); closeSheet(); toast('Logged out');
  location.hash = '#/';
  route();
}

// ---------------------------------------------------------------- events (the page policy blocks inline handlers)
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  switch (a) {
    case 'account': return openAccount();
    case 'close-sheet': e.preventDefault(); return closeSheet();
    case 'go-orders': e.preventDefault(); closeSheet(); location.hash = '#/orders'; return;
    case 'deliv-yes': return confirmReceived(el, el.dataset.id);
    case 'deliv-problem': return openProblem(el.dataset.id, el.dataset.kind);
    case 'deliv-send': return sendProblem(el, el.dataset.id, el.dataset.kind);
    case 'close-sheet-bg': if (e.target === el) closeSheet(); return;
    case 'reload': return route();
    case 'open-item': return openItem(Number(el.dataset.id));
    case 'sheet-qty': {
      const q = $('#sq');
      q.textContent = Math.min(20, Math.max(1, Number(q.textContent) + Number(el.dataset.d)));
      return sheetTotal(Number(document.querySelector('[data-action=add-to-cart]').dataset.id));
    }
    case 'add-to-cart': return addToCart(Number(el.dataset.id));
    case 'go-checkout': location.hash = '#/checkout'; return;
    case 'jump': {
      e.preventDefault();
      const t = $('#cat-' + el.dataset.cat);
      if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    case 'line-qty': {
      const l = S.cart[Number(el.dataset.i)];
      l.qty = Math.min(20, l.qty + Number(el.dataset.d));
      if (l.qty <= 0) S.cart.splice(Number(el.dataset.i), 1);
      saveCart();
      return checkoutPage();
    }
    case 'quick-add': {
      const it = findItem(Number(el.dataset.id));
      if (!it) return;
      const key = `${it.id}:`;
      const line = S.cart.find((l) => l.key === key);
      if (line) line.qty = Math.min(20, line.qty + 1);
      else S.cart.push({ key, itemId: it.id, name: it.name, price: it.price, qty: 1, optionIds: [], optionNames: [] });
      saveCart();
      return checkoutPage();
    }
    case 'pick-date': return openCalendar();
    case 'cal-nav': {
      let { y, m } = S.cal; m += Number(el.dataset.d);
      if (m < 0) { m = 11; y--; } else if (m > 11) { m = 0; y++; }
      S.cal = { y, m };
      $('#overlay .sheet').innerHTML = calendarHtml();
      return;
    }
    case 'cal-day': {
      S.date = el.dataset.date; store.set('pf.date', S.date);
      closeSheet();
      return route();
    }
    case 'pick-time': return openTimes();
    case 'time-pick': {
      S.checkout.slot = el.dataset.iso; saveCheckout();
      const date = S.date || todayLusaka();
      closeSheet();
      const lab = $('#slot-label'); if (lab) lab.textContent = slotLabel(S.checkout.slot, date, date === todayLusaka());
      return;
    }
    case 'back-menu': return;
    case 'place-order': return placeOrder(el);
    case 'pay': return pay(el, el.dataset.id);
    case 'cancel-open': return openCancel(el.dataset.id, el.dataset.pct);
    case 'cancel-confirm': return cancelOrder(el, el.dataset.id);
    case 'auth-tab': return openAuth(el.dataset.mode, el.dataset.then || null);
    case 'logout': return logout();
    default:
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('pick')) { e.preventDefault(); openItem(Number(e.target.dataset.id)); }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'auth-form') { e.preventDefault(); submitAuth(e.target); }
});

document.addEventListener('change', async (e) => {
  const k = e.target.dataset.change;
  if (!k) return;
  if (k === 'date') { S.date = e.target.value; store.set('pf.date', S.date); return menuPage(); }
  if (k === 'type') { S.checkout.type = e.target.value; saveCheckout(); return checkoutPage(); }
  if (k === 'zone') { S.checkout.zoneId = e.target.value; saveCheckout(); return checkoutPage(); }
  if (k === 'slot') { S.checkout.slot = e.target.value; saveCheckout(); return; }
  if (k === 'method') { const m = METHODS.find((x) => x.id === e.target.value); $('#phone-box').hidden = !m.phone; }
});

document.addEventListener('input', (e) => {
  const k = e.target.dataset.input;
  if (!k) return;
  S.checkout[k] = e.target.value;
  saveCheckout();
});

document.addEventListener('change', (e) => {
  if (e.target.name === 'opt') {
    const b = document.querySelector('[data-action=add-to-cart]');
    if (b) sheetTotal(Number(b.dataset.id));
  }
});

// ---------------------------------------------------------------- start
(async function start() {
  try {
    await loadBasics();
  } catch (e) {
    fail(e);
    return;
  }
  await route();
})();

// ---------------------------------------------------------------- installable app (PWA)
let installEvent = null;
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => { /* the site works without it */ }); });
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  const b = document.querySelector('#install-btn');
  if (b) b.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  const b = document.querySelector('#install-btn');
  if (b) b.hidden = true;
});
document.addEventListener('click', async (e) => {
  if (!e.target.closest('[data-action=install]') || !installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice.catch(() => null);
  installEvent = null;
  const b = document.querySelector('#install-btn');
  if (b) b.hidden = true;
});
