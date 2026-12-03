import { api } from './api.js';
import { esc, money, store, todayLusaka, addDays, fmtDate } from './util.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const DEMO = ['localhost', '127.0.0.1'].includes(location.hostname) || location.hash.includes('demo');
const TABS = [['dashboard', 'Dashboard'], ['orders', 'Orders'], ['menu', 'Menu and stock'], ['zones', 'Delivery areas'], ['settings', 'Settings'], ['staff', 'Staff']];
const A = { user: null, tab: store.get('pf.adminTab', 'dashboard'), date: todayLusaka(), days: 7, menu: null, zones: null, settings: null, staff: null, dash: null };

const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); };
const showErr = (el, msg) => { if (el) el.innerHTML = `<p class="alert error" role="alert">${esc(msg)}</p>`; };
function busy(btn, on) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin"></span>'; }
  else { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }
}
const num = (v) => (String(v).trim() === '' ? undefined : Number(v));

let lastFocus = null;
function openSheet(html, wide) {
  lastFocus = document.activeElement;
  $('#overlay').innerHTML = `<div class="overlay" data-action="bg"><div class="sheet ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const f = $('#overlay').querySelector('input:not([type=checkbox]), textarea, select'); if (f) f.focus();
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
const head = (t) => `<div class="sheet-head"><h2>${t}</h2><button class="x" type="button" data-action="close" aria-label="Close">×</button></div>`;
const field = (id, label, input, hint) => `<div class="field"><label for="${id}">${label}</label>${input}${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;

// ---------------------------------------------------------------- start and login
async function start() {
  try { A.user = (await api.get('/auth/me')).user; } catch (e) { A.user = null; }
  paintWho();
  if (!A.user) return loginScreen();
  if (A.user.role !== 'admin') return app.innerHTML = `<div class="wrap"><div class="panel block-box"><h2>This screen is for the admin</h2><p class="hint" style="margin-top:6px">You are logged in as ${esc(A.user.fullName)} (${esc(A.user.role)}).</p><button class="btn ghost block" style="margin-top:16px" type="button" data-action="logout">Log out</button></div></div>`;
  shell();
}
function paintWho() { $('#who').textContent = A.user ? A.user.fullName : 'Log in'; $('#live').hidden = true; }

function loginScreen() {
  app.innerHTML = `<div class="wrap"><div class="panel block-box"><h2 style="font-size:24px">Admin log in</h2>
    <form id="login" novalidate>
      <div class="field"><label for="em">Email</label><input id="em" name="email" type="email" autocomplete="username" required value="${DEMO ? 'admin@plateful.test' : ''}"></div>
      <div class="field"><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required></div>
      <div id="err"></div><button class="btn block" style="margin-top:18px" type="submit">Log in</button>
    </form>${DEMO ? '<p class="hint" style="margin-top:12px">Demo password: <b>Plateful#2026</b></p>' : ''}</div></div>`;
}

function shell() {
  app.innerHTML = `<nav class="admin-nav" aria-label="Admin sections"><div class="wrap wide">${TABS.map(([k, l]) => `<button type="button" data-action="tab" data-tab="${k}" ${A.tab === k ? 'aria-current="page"' : ''}>${l}</button>`).join('')}</div></nav>
    <div class="wrap wide" id="page"></div>`;
  return show();
}

async function show() {
  const page = $('#page');
  page.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div>';
  document.querySelectorAll('.admin-nav button').forEach((b) => (b.dataset.tab === A.tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  try {
    if (A.tab === 'dashboard') await dashboard(page);
    else if (A.tab === 'orders') await ordersTab(page);
    else if (A.tab === 'menu') await menuTab(page);
    else if (A.tab === 'zones') await zonesTab(page);
    else if (A.tab === 'settings') await settingsTab(page);
    else await staffTab(page);
  } catch (e) {
    if (e.status === 401) { A.user = null; paintWho(); return loginScreen(); }
    page.innerHTML = `<div class="empty"><h2>That did not load</h2><p>${esc(e.message)}</p><button class="btn" data-action="reload">Try again</button></div>`;
  }
}

// ---------------------------------------------------------------- dashboard
const shortDay = (d) => fmtDate(d).split(' ').slice(0, 2).join(' ');
async function dashboard(page) {
  const d = (A.dash = await api.get('/admin/dashboard?days=' + A.days));
  const s = d.summary;
  const maxRev = Math.max(1, ...d.series.map((x) => x.revenue));
  const maxH = Math.max(1, ...d.busyHours.map((x) => x.orders));
  const maxQ = Math.max(1, ...d.topItems.map((x) => x.qty));
  const peak = d.busyHours.reduce((m, x) => (x.orders > m.orders ? x : m), { orders: 0, hour: 0 });
  const bestDay = d.series.reduce((m, x) => (x.revenue > m.revenue ? x : m), { revenue: 0 });
  const every = d.days > 14 ? 5 : d.days > 7 ? 2 : 1;
  page.innerHTML = `
    <div class="pagehead"><h1>Dashboard</h1>
      <div class="row-end"><label for="range" class="sr">Period</label><select id="range" class="small" data-change="range">${[1, 7, 14, 30].map((n) => `<option value="${n}" ${n === d.days ? 'selected' : ''}>${n === 1 ? 'Today' : 'Last ' + n + ' days'}</option>`).join('')}</select></div></div>
    <div class="tiles">
      <div class="tile-stat"><div class="k">Sales</div><div class="v">${money(s.revenue)}</div><div class="s">${s.deliveries} delivery · ${s.pickups} pickup</div></div>
      <div class="tile-stat"><div class="k">Orders</div><div class="v">${s.orders}</div><div class="s">${s.cancelled} cancelled</div></div>
      <div class="tile-stat"><div class="k">Average order</div><div class="v">${money(s.averageOrder)}</div></div>
      <div class="tile-stat"><div class="k">Refunded</div><div class="v ${s.refunded ? 'stat-neg' : ''}">${money(s.refunded)}</div><div class="s">${s.refundCount} refund${s.refundCount === 1 ? '' : 's'}</div></div>
    </div>
    <div class="block-box"><h2>Sales per day</h2>
      ${s.orders ? '' : '<p class="note-line">No sales in this period yet. Orders appear here once customers have paid.</p>'}
      <div class="chart" role="img" aria-label="Sales per day">${d.series.map((x, i) => `<div class="col" title="${esc(fmtDate(x.date))}: ${money(x.revenue)}"><div class="b ${x.revenue ? '' : 'zero'}" style="height:${Math.round((x.revenue / maxRev) * 100)}%"></div><span class="l">${i % every === 0 ? shortDay(x.date) : '&nbsp;'}</span></div>`).join('')}</div>
      ${bestDay.revenue ? `<p class="note-line">Best day: ${esc(fmtDate(bestDay.date))} with ${money(bestDay.revenue)}.</p>` : ''}</div>
    <div class="two">
      <div class="block-box"><h2>Best sellers</h2>
        ${d.topItems.length ? d.topItems.map((x) => `<div class="hbar"><span class="nm">${esc(x.name)}</span><span>${x.qty} sold</span><div class="tr"><i style="width:${Math.round((x.qty / maxQ) * 100)}%"></i></div></div>`).join('') : '<p class="note-line">Nothing sold yet.</p>'}</div>
      <div class="block-box"><h2>Busy hours</h2>
        <div class="chart hours" role="img" aria-label="Orders by hour of day">${d.busyHours.map((x) => `<div class="col ${x.orders === peak.orders && x.orders ? 'peak' : ''}" title="${x.hour}:00 · ${x.orders} orders"><div class="b ${x.orders ? '' : 'zero'}" style="height:${Math.round((x.orders / maxH) * 100)}%"></div><span class="l">${x.hour % 3 === 0 ? x.hour : '&nbsp;'}</span></div>`).join('')}</div>
        ${peak.orders ? `<p class="note-line">Busiest around ${peak.hour}:00. Have the kitchen ready before then.</p>` : ''}</div>
    </div>
    <div class="block-box"><h2>Suggested portions for tomorrow</h2>
      <p class="hint">Worked out from what sold on the same weekday over the last 4 weeks, plus 15% spare. It only suggests; you decide.</p>
      ${stockTable(d.stockSuggestions)}</div>`;
}

function stockTable(rows) {
  if (!rows.length) return '<p class="note-line">No items with tracked stock yet.</p>';
  return `<table class="t"><thead><tr><th>Item</th><th class="num">Default</th><th class="num">Sold (4 wks)</th><th class="num">Suggested</th><th></th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.current}</td><td class="num">${r.sold4w}</td>
      <td class="num">${r.suggested === null ? '<span class="hint">not enough data</span>' : `<b>${r.suggested}</b>`}</td>
      <td class="num">${r.suggested === null ? '' : `<button class="chip" type="button" data-action="apply-tip" data-id="${r.id}" data-n="${r.suggested}">Use for tomorrow</button>`}</td></tr>`).join('')}</tbody></table>`;
}

// ---------------------------------------------------------------- orders and payments
const PAY_NAME = { mtn: 'MTN MoMo', airtel: 'Airtel Money', zamtel: 'Zamtel Kwacha', card: 'Card', cash: 'Cash' };
const ORDER_NAME = { placed: 'Waiting for the kitchen', accepted: 'Accepted', preparing: 'Preparing', ready: 'Ready', out_for_delivery: 'Out for delivery', delivered: 'Delivered', collected: 'Collected', cancelled: 'Cancelled', failed_delivery: 'Delivery failed', awaiting_confirmation: 'Delivered (rider says)', disputed: 'Problem reported' };
const PAY_STYLE = { waiting: ['#fff3cd', '#7a5b00'], paid: ['#e3f6e8', '#14663a'], refunded: ['#e8eefc', '#274690'], refund_due: ['#fde4e1', '#9b1c10'], cash: ['#eeeeee', '#333333'], unpaid: ['#eeeeee', '#555555'] };
const whenLusaka = (v) => (v ? new Date(v).toLocaleString('en-GB', { timeZone: 'Africa/Lusaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
function payChip(o) {
  const text = {
    waiting: 'Paid · waiting for the kitchen',
    paid: 'Paid',
    refunded: 'Refunded ' + money(o.refunded) + (o.held ? ' · kept ' + money(o.held) : ''),
    refund_due: 'Refund due',
    cash: 'Cash on pickup',
    unpaid: 'Not paid',
  }[o.paymentState] || 'Not paid';
  const [bg, fg] = PAY_STYLE[o.paymentState] || PAY_STYLE.unpaid;
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:${bg};color:${fg}">${esc(text)}</span>`;
}
function statusCell(o) {
  let s = esc(ORDER_NAME[o.status] || o.status);
  if (o.status === 'cancelled' && o.cancelReason) s += `<div class="hint">${esc(o.cancelReason)}</div>`;
  if (o.status === 'awaiting_confirmation') s += `<div class="hint">Customer has not confirmed yet · since ${esc(whenLusaka(o.deliveredClaimedAt))}</div>`;
  if (o.status === 'delivered' && o.orderType === 'delivery' && o.deliveryConfirmedBy) {
    s += `<div class="hint">${esc({ customer: 'Confirmed by the customer', auto: 'Confirmed automatically (no answer)', admin: 'Marked by the admin' }[o.deliveryConfirmedBy] || '')}</div>`;
  }
  if (o.status === 'disputed') s += `<div class="hint">${esc(o.disputeReason || '')}</div>`;
  if (o.status === 'out_for_delivery' && o.orderType === 'delivery') s += `<div style="margin-top:6px"><button class="chip" type="button" data-action="track" data-id="${o.id}">Track on map</button></div>`;
  if (o.status === 'disputed' || o.status === 'awaiting_confirmation') {
    s += `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px"><button class="chip" type="button" data-action="resolve" data-id="${o.id}" data-do="mark_delivered">Mark delivered</button><button class="chip" type="button" data-action="resolve" data-id="${o.id}" data-do="refund">Refund in full</button></div>`;
  }
  return s;
}
async function ordersTab(page) {
  const f = A.ofilter || 'all';
  const d = await api.get('/admin/orders?filter=' + encodeURIComponent(f));
  const opt = (v, label) => `<option value="${v}" ${f === v ? 'selected' : ''}>${label}</option>`;
  page.innerHTML = `
    <div class="pagehead"><h1>Orders and payments</h1>
      <div class="row-end"><label for="of" class="sr">Show</label><select id="of" class="small" data-change="ofilter">${opt('all', 'All paid orders')}${opt('waiting', 'Waiting for the kitchen (' + d.waiting + ')')}${opt('attention', 'Delivery needs attention (' + d.attention + ')')}${opt('refunds', 'Cancelled and refunds')}</select></div></div>
    <p class="hint">An order appears here as soon as it is paid, before the kitchen accepts it. If the kitchen rejects or cancels it, the refund shows next to it.</p>
    ${d.waiting ? `<p class="note-line"><b>${d.waiting}</b> paid order${d.waiting === 1 ? ' is' : 's are'} waiting for the kitchen to accept.</p>` : ''}
    ${d.attention ? `<p class="note-line"><b>${d.attention}</b> deliver${d.attention === 1 ? 'y has' : 'ies have'} not been confirmed by the customer yet, or ${d.attention === 1 ? 'was' : 'were'} reported as a problem.</p>` : ''}
    <div class="block-box" style="overflow-x:auto">
      ${d.orders.length ? `<table class="t"><thead><tr><th>Order</th><th>Customer</th><th>Placed</th><th class="num">Total</th><th>Order status</th><th>Payment</th></tr></thead><tbody>
        ${d.orders.map((o) => `<tr><td><b>${esc(o.orderNo)}</b><div class="hint">${esc(o.orderType)}</div></td><td>${esc(o.customer)}</td><td>${esc(whenLusaka(o.placedAt))}</td><td class="num">${money(o.total)}</td><td>${statusCell(o)}</td><td>${payChip(o)}<div class="hint">${esc(PAY_NAME[o.method] || '')}</div></td></tr>`).join('')}
      </tbody></table>` : '<p class="note-line">Nothing to show here yet.</p>'}
    </div>`;
}

// ---------------------------------------------------------------- menu and stock
async function menuTab(page) {
  A.menu = await api.get('/admin/menu?date=' + A.date);
  const dates = Array.from({ length: 8 }, (_, i) => addDays(todayLusaka(), i));
  page.innerHTML = `
    <div class="pagehead"><h1>Menu and stock</h1>
      <div class="row-end"><button class="btn ghost" type="button" data-action="cat-new">Add section</button><button class="btn" type="button" data-action="item-new">Add item</button></div></div>
    <div class="row-end"><label for="sd" class="hint">Portions shown for</label>
      <select id="sd" class="small" data-change="sdate">${dates.map((d, i) => `<option value="${d}" ${d === A.date ? 'selected' : ''}>${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : fmtDate(d)}</option>`).join('')}</select></div>
    ${A.menu.categories.map((c) => `<div class="block-box"><div class="pagehead" style="margin:0 0 4px"><h2>${esc(c.name)}${c.isActive ? '' : ' <span class="badge">hidden</span>'}</h2>
        <button class="chip" type="button" data-action="cat-edit" data-id="${c.id}">Rename or hide</button></div>
      ${c.items.length ? c.items.map(itemRow).join('') : '<p class="note-line">No items in this section.</p>'}</div>`).join('')}`;
}

function itemRow(i) {
  const stock = i.portionsLeft === null ? 'Stock not tracked'
    : `${i.portionsLeft} of ${i.portionsTotal} left${i.portionsLeft === 0 ? ' · <b class="stat-neg">sold out</b>' : i.portionsLeft <= i.lowStockThreshold ? ' · <b style="color:var(--amber)">low</b>' : ''}`;
  const th = `<div class="tile th"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><circle cx="24" cy="24" r="15"/><circle cx="24" cy="24" r="8"/></svg>${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="" loading="lazy">` : ''}</div>`;
  return `<div class="menu-item ${i.isAvailable ? '' : 'hidden-item'}">
    ${th}<div><div class="nm">${esc(i.name)} · ${money(i.price)}</div><div class="sub">${stock}</div></div>
    <div class="row-end"><label class="switch" title="Show on the menu"><input type="checkbox" data-change="avail" data-id="${i.id}" ${i.isAvailable ? 'checked' : ''} aria-label="Available: ${esc(i.name)}"><i></i></label>
      <button class="chip" type="button" data-action="item-edit" data-id="${i.id}">Edit</button></div></div>`;
}

const findItem = (id) => A.menu.categories.flatMap((c) => c.items).find((i) => i.id === Number(id));

function itemSheet(item) {
  const isNew = !item;
  const it = item || { name: '', description: '', price: '', imageUrl: '', isAvailable: true, dailyPortions: null, lowStockThreshold: 5, prepMinutes: 15, options: [] };
  openSheet(`${head(isNew ? 'Add item' : 'Edit item')}
    <form id="item-form" data-id="${isNew ? '' : it.id}" novalidate><div class="formgrid">
      <div class="full">${field('f-name', 'Name', `<input id="f-name" name="name" type="text" maxlength="80" value="${esc(it.name)}">`)}</div>
      ${field('f-cat', 'Section', `<select id="f-cat" name="category_id">${A.menu.categories.map((c) => `<option value="${c.id}" ${item && c.items.some((x) => x.id === it.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`)}
      ${field('f-price', 'Price (K)', `<input id="f-price" name="price" type="number" min="0" step="0.5" inputmode="decimal" value="${esc(it.price)}">`)}
      <div class="full">${field('f-desc', 'Description', `<input id="f-desc" name="description" type="text" maxlength="300" value="${esc(it.description || '')}">`)}</div>
      ${field('f-prep', 'Cooking time (minutes)', `<input id="f-prep" name="prep_minutes" type="number" min="1" max="240" value="${esc(it.prepMinutes)}">`)}
      ${field('f-por', 'Portions per day', `<input id="f-por" name="daily_portions" type="number" min="0" max="1000" value="${it.dailyPortions ?? ''}" placeholder="Not tracked">`, 'Leave empty if you do not count this item.')}
      ${field('f-low', 'Warn when this few are left', `<input id="f-low" name="low_stock_threshold" type="number" min="0" max="100" value="${esc(it.lowStockThreshold)}">`)}
      <div class="field"><span class="label">On the menu</span><label class="switch" style="margin-top:6px"><input type="checkbox" name="is_available" ${it.isAvailable ? 'checked' : ''}><i></i></label></div>
      <div class="full">${field('f-img', 'Picture link (optional)', `<input id="f-img" name="image_url" type="text" placeholder="https://…" value="${esc(it.imageUrl || '')}">`, 'Use a link to a photo. Without one, the menu shows a plain grey plate.')}</div>
    </div>
    ${!isNew && it.dailyPortions !== null ? `<div class="block-box" style="margin-top:6px"><h2>Portions for ${esc(fmtDate(A.date))}</h2>
      <p class="hint">Now ${it.portionsLeft} of ${it.portionsTotal}. Portions already sold stay sold.</p>
      <div class="row-end" style="margin-top:8px"><input class="small" id="f-day" type="number" min="0" max="1000" value="${it.portionsTotal}" style="width:110px" aria-label="Portions for this date"><button class="btn ghost" type="button" data-action="set-day" data-id="${it.id}" style="padding:10px 16px">Set</button></div></div>` : ''}
    <div id="err"></div><button class="btn block" style="margin-top:16px" type="submit">${isNew ? 'Add item' : 'Save changes'}</button></form>
    ${isNew ? '' : optionsBlock(it)}`, true);
}

function optionsBlock(it) {
  return `<div class="block-box"><h2>Extras</h2>
    ${it.options.map((o) => `<div class="opt-row"><span>${esc(o.name)}${o.isActive ? '' : ' <span class="badge">off</span>'}</span><span class="num">+${money(o.extraPrice)}</span>
      <button class="chip" type="button" data-action="opt-toggle" data-id="${o.id}" data-item="${it.id}" data-on="${o.isActive ? 0 : 1}">${o.isActive ? 'Turn off' : 'Turn on'}</button></div>`).join('') || '<p class="note-line">No extras yet.</p>'}
    <form id="opt-form" data-item="${it.id}" class="opt-row" style="margin-top:8px" novalidate>
      <input name="name" type="text" maxlength="60" placeholder="e.g. Extra beef" aria-label="Extra name"><input name="extra_price" type="number" min="0" step="0.5" placeholder="K" aria-label="Extra price"><button class="chip" type="submit">Add</button></form>
    <div id="opt-err"></div></div>`;
}

// ---------------------------------------------------------------- zones
async function zonesTab(page) {
  A.zones = (await api.get('/admin/zones')).zones;
  page.innerHTML = `<div class="pagehead"><h1>Delivery areas</h1><button class="btn" type="button" data-action="zone-new">Add area</button></div>
    <div class="block-box"><table class="t"><thead><tr><th>Area</th><th>How</th><th class="num">Fee</th><th></th></tr></thead><tbody>
    ${A.zones.map((z) => `<tr><td><b>${esc(z.name)}</b>${z.isActive ? '' : ' <span class="badge">off</span>'}<div class="hint">${esc(z.description || '')}</div></td>
      <td>${z.deliveryType === 'courier' ? 'Courier (Yango)' : 'Our riders'}</td><td class="num">${money(z.fee)}</td>
      <td class="num"><button class="chip" type="button" data-action="zone-edit" data-id="${z.id}">Edit</button></td></tr>`).join('')}</tbody></table>
      <p class="note-line">Courier areas are booked by the kitchen once the order is ready. Customers pay the fee shown here.</p></div>`;
}
function zoneSheet(z) {
  const v = z || { name: '', description: '', deliveryType: 'own_rider', fee: '', isActive: true };
  openSheet(`${head(z ? 'Edit area' : 'Add area')}<form id="zone-form" data-id="${z ? z.id : ''}" novalidate>
    ${field('z-name', 'Name', `<input id="z-name" name="name" type="text" maxlength="80" value="${esc(v.name)}">`)}
    ${field('z-desc', 'Places covered', `<input id="z-desc" name="description" type="text" maxlength="200" value="${esc(v.description || '')}">`)}
    <div class="formgrid">${field('z-type', 'Delivered by', `<select id="z-type" name="delivery_type"><option value="own_rider" ${v.deliveryType === 'own_rider' ? 'selected' : ''}>Our riders</option><option value="courier" ${v.deliveryType === 'courier' ? 'selected' : ''}>Courier (Yango)</option></select>`)}
      ${field('z-fee', 'Fee (K)', `<input id="z-fee" name="fee" type="number" min="0" step="0.5" value="${esc(v.fee)}">`)}</div>
    <div class="field"><span class="label">Taking orders</span><label class="switch" style="margin-top:6px"><input type="checkbox" name="is_active" ${v.isActive ? 'checked' : ''}><i></i></label></div>
    <div id="err"></div><button class="btn block" style="margin-top:16px" type="submit">Save</button></form>`);
}

// ---------------------------------------------------------------- settings
async function settingsTab(page) {
  const { settings: s, refundRules } = (A.settings = await api.get('/admin/settings'));
  page.innerHTML = `<div class="pagehead"><h1>Settings</h1></div>
    <form id="settings-form" class="block-box" novalidate><h2>Restaurant</h2><div class="formgrid">
      <div class="full">${field('s-name', 'Name', `<input id="s-name" name="name" type="text" maxlength="80" value="${esc(s.name)}">`, 'Shown at the top of the customer menu. Change it to rebrand.')}</div>
      <div class="full">${field('s-tag', 'Tagline', `<input id="s-tag" name="tagline" type="text" maxlength="120" value="${esc(s.tagline || '')}">`)}</div>
      ${field('s-phone', 'Phone', `<input id="s-phone" name="phone" type="tel" value="${esc(s.phone || '')}">`)}
      ${field('s-email', 'Email', `<input id="s-email" name="email" type="email" value="${esc(s.email || '')}">`)}
      <div class="full">${field('s-addr', 'Address', `<input id="s-addr" name="address" type="text" maxlength="200" value="${esc(s.address || '')}">`)}</div>
      ${field('s-open', 'Opens', `<input id="s-open" name="opening_time" type="time" value="${esc(s.openingTime)}">`)}
      ${field('s-close', 'Closes', `<input id="s-close" name="closing_time" type="time" value="${esc(s.closingTime)}">`)}
      ${field('s-min', 'Smallest delivery order (K)', `<input id="s-min" name="min_delivery_order" type="number" min="0" step="1" value="${esc(s.minDeliveryOrder)}">`)}
      ${field('s-slot', 'Time slot length (minutes)', `<input id="s-slot" name="slot_minutes" type="number" min="10" max="120" value="${esc(s.slotMinutes)}">`, 'For orders booked for later.')}
      ${field('s-max', 'Orders per time slot', `<input id="s-max" name="max_orders_per_slot" type="number" min="1" max="100" value="${esc(s.maxOrdersPerSlot)}">`)}
    </div><div id="err"></div><button class="btn" style="margin-top:16px" type="submit">Save settings</button></form>
    <div class="block-box"><h2>Refunds when a customer cancels</h2>
      <p class="hint">The share of the payment returned at each stage. Customers see these before they pay.</p>
      <form id="rules-form" novalidate>${refundRules.map((r) => `<div class="opt-row" style="grid-template-columns:1fr 100px"><label for="r-${esc(r.stage)}">${esc(r.label)}</label><input id="r-${esc(r.stage)}" data-stage="${esc(r.stage)}" type="number" min="0" max="100" value="${r.refundPercent}" aria-label="Percent refunded: ${esc(r.label)}"></div>`).join('')}
      <div id="rules-err"></div><button class="btn ghost" style="margin-top:12px" type="submit">Save percentages</button></form></div>`;
}

// ---------------------------------------------------------------- staff
async function staffTab(page) {
  A.staff = (await api.get('/admin/staff')).staff;
  page.innerHTML = `<div class="pagehead"><h1>Staff</h1><button class="btn" type="button" data-action="staff-new">Add staff</button></div>
    <div class="block-box"><table class="t"><thead><tr><th>Name</th><th>Role</th><th>Last login</th><th class="num">Active</th></tr></thead><tbody>
    ${A.staff.map((u) => `<tr><td><b>${esc(u.fullName)}</b><div class="hint">${esc(u.email)}</div></td><td>${esc(u.role)}</td>
      <td class="hint">${u.lastLoginAt ? esc(new Date(u.lastLoginAt).toLocaleString('en-GB', { timeZone: 'Africa/Lusaka', dateStyle: 'medium', timeStyle: 'short' })) : 'Never'}</td>
      <td class="num">${u.id === A.user.id ? '<span class="hint">You</span>' : `<label class="switch"><input type="checkbox" data-change="staff-active" data-id="${u.id}" ${u.isActive ? 'checked' : ''} aria-label="Active: ${esc(u.fullName)}"><i></i></label>`}</td></tr>`).join('')}</tbody></table>
      <p class="note-line">Turning someone off logs them out on their next action. Customers sign up on their own and do not appear here.</p></div>`;
}
function staffSheet() {
  openSheet(`${head('Add staff')}<form id="staff-form" novalidate>
    ${field('u-name', 'Full name', '<input id="u-name" name="full_name" type="text" maxlength="100">')}
    ${field('u-email', 'Email', '<input id="u-email" name="email" type="email">')}
    <div class="formgrid">${field('u-role', 'Role', '<select id="u-role" name="role"><option value="kitchen">Kitchen</option><option value="rider">Rider</option><option value="admin">Admin</option></select>')}
      ${field('u-pw', 'Password', '<input id="u-pw" name="password" type="text" autocomplete="off">', '8 or more, letters and numbers.')}</div>
    <div id="err"></div><button class="btn block" style="margin-top:16px" type="submit">Create account</button></form>`);
}

// ---------------------------------------------------------------- events
const setTab = (t) => { A.tab = t; store.set('pf.adminTab', t); return show(); };

async function save(btn, errEl, fn, done) {
  busy(btn, true);
  try { await fn(); closeSheet(); if (done) toast(done); await show(); }
  catch (e) { busy(btn, false); showErr(errEl, e.message); }
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action, id = el.dataset.id;
  switch (a) {
    case 'bg': if (e.target === el) closeSheet(); return;
    case 'close': return closeSheet();
    case 'reload': return show();
    case 'tab': return setTab(el.dataset.tab);
    case 'who': return A.user && openSheet(`${head(esc(A.user.fullName))}<button class="btn ghost block" type="button" data-action="logout">Log out</button>`);
    case 'logout': try { await api.post('/auth/logout'); } catch (err) { /* ignore */ } A.user = null; closeSheet(); paintWho(); return loginScreen();
    case 'cat-new': return openSheet(`${head('Add section')}<form id="cat-form" data-id="" novalidate>${field('c-name', 'Name', '<input id="c-name" name="name" type="text" maxlength="60">')}<div id="err"></div><button class="btn block" style="margin-top:16px" type="submit">Add</button></form>`);
    case 'cat-edit': {
      const c = A.menu.categories.find((x) => x.id === Number(id));
      return openSheet(`${head('Edit section')}<form id="cat-form" data-id="${c.id}" novalidate>${field('c-name', 'Name', `<input id="c-name" name="name" type="text" maxlength="60" value="${esc(c.name)}">`)}
        <div class="field"><span class="label">Shown on the menu</span><label class="switch" style="margin-top:6px"><input type="checkbox" name="is_active" ${c.isActive ? 'checked' : ''}><i></i></label></div>
        <div id="err"></div><button class="btn block" style="margin-top:16px" type="submit">Save</button></form>`);
    }
    case 'item-new': return itemSheet(null);
    case 'item-edit': return itemSheet(findItem(id));
    case 'set-day': {
      const n = num($('#f-day').value);
      if (n === undefined) return;
      busy(el, true);
      try { await put(`/admin/items/${id}/stock`, { date: A.date, portions: n }); toast('Portions updated'); A.menu = await api.get('/admin/menu?date=' + A.date); itemSheet(findItem(id)); }
      catch (err) { busy(el, false); toast(err.message); }
      return;
    }
    case 'opt-toggle':
      try { await api.patch(`/admin/options/${id}`, { is_active: el.dataset.on === '1' }); A.menu = await api.get('/admin/menu?date=' + A.date); itemSheet(findItem(el.dataset.item)); } catch (err) { toast(err.message); }
      return;
    case 'zone-new': return zoneSheet(null);
    case 'zone-edit': return zoneSheet(A.zones.find((z) => z.id === Number(id)));
    case 'staff-new': return staffSheet();
    case 'track': {
      openSheet(`${head('Live delivery')}<div id="trackmap"></div>`, true);
      try { const { startTracking } = await import('./trackmap.js'); startTracking($('#trackmap'), id); }
      catch (err) { const b = $('#trackmap'); if (b) b.textContent = 'The map could not load.'; }
      return;
    }
    case 'resolve': {
      const refund = el.dataset.do === 'refund';
      if (!window.confirm(refund ? 'Refund this customer in full? This cannot be undone.' : 'Mark this order as delivered?')) return;
      busy(el, true);
      try { await api.post(`/orders/${id}/resolve`, { action: el.dataset.do }); toast(refund ? 'Refunded in full' : 'Marked as delivered'); return show(); }
      catch (err) { busy(el, false); toast(err.message); }
      return;
    }
    case 'apply-tip': {
      busy(el, true);
      try { await put(`/admin/items/${id}/stock`, { date: addDays(todayLusaka(), 1), portions: Number(el.dataset.n) }); toast('Set for tomorrow'); el.textContent = 'Done'; el.disabled = true; }
      catch (err) { busy(el, false); toast(err.message); }
      return;
    }
    default:
  }
});

// The shared api helper has no PUT, so this small one adds it.
async function put(path, body) {
  const res = await fetch('/api' + path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  let data = null; try { data = await res.json(); } catch (e) { /* none */ }
  if (!res.ok) throw Object.assign(new Error((data && data.error) || 'Something went wrong.'), { status: res.status });
  return data;
}

document.addEventListener('change', async (e) => {
  const k = e.target.dataset.change;
  if (!k) return;
  try {
    if (k === 'range') { A.days = Number(e.target.value); return show(); }
    if (k === 'ofilter') { A.ofilter = e.target.value; return show(); }
    if (k === 'sdate') { A.date = e.target.value; return show(); }
    if (k === 'avail') { await api.patch(`/admin/items/${e.target.dataset.id}`, { is_available: e.target.checked }); toast(e.target.checked ? 'Back on the menu' : 'Hidden from the menu'); return show(); }
    if (k === 'staff-active') { await api.patch(`/admin/staff/${e.target.dataset.id}/active`, { is_active: e.target.checked }); toast(e.target.checked ? 'Account turned on' : 'Account turned off'); return show(); }
  } catch (err) { toast(err.message); show(); }
});

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button[type=submit]'), err = f.querySelector('#err') || $('#err');
  const fd = Object.fromEntries(new FormData(f).entries());
  switch (f.id) {
    case 'login': {
      busy(btn, true);
      try { A.user = (await api.post('/auth/login', { email: fd.email, password: fd.password })).user; paintWho(); return start(); }
      catch (x) { busy(btn, false); return showErr(err, x.message); }
    }
    case 'item-form': {
      const body = {
        name: fd.name, category_id: Number(fd.category_id), price: num(fd.price), description: fd.description, prep_minutes: num(fd.prep_minutes),
        daily_portions: num(fd.daily_portions) ?? null, low_stock_threshold: num(fd.low_stock_threshold), is_available: f.querySelector('[name=is_available]').checked,
        image_url: fd.image_url,
      };
      if (body.price === undefined) return showErr(err, 'Enter a price.');
      if (!f.dataset.id) return save(btn, err, () => api.post('/admin/items', body), 'Item added');
      return save(btn, err, () => api.patch(`/admin/items/${f.dataset.id}`, body), 'Saved');
    }
    case 'opt-form': {
      if (!fd.name.trim()) return;
      try { await api.post(`/admin/items/${f.dataset.item}/options`, { name: fd.name, extra_price: num(fd.extra_price) ?? 0 }); A.menu = await api.get('/admin/menu?date=' + A.date); return itemSheet(findItem(f.dataset.item)); }
      catch (x) { return showErr($('#opt-err'), x.message); }
    }
    case 'cat-form': {
      const body = { name: fd.name }; const t = f.querySelector('[name=is_active]'); if (t) body.is_active = t.checked;
      return f.dataset.id ? save(btn, err, () => api.patch(`/admin/categories/${f.dataset.id}`, body), 'Saved') : save(btn, err, () => api.post('/admin/categories', body), 'Section added');
    }
    case 'zone-form': {
      const body = { name: fd.name, description: fd.description, delivery_type: fd.delivery_type, fee: num(fd.fee), is_active: f.querySelector('[name=is_active]').checked };
      if (body.fee === undefined) return showErr(err, 'Enter a fee.');
      return f.dataset.id ? save(btn, err, () => api.patch(`/admin/zones/${f.dataset.id}`, body), 'Saved') : save(btn, err, () => api.post('/admin/zones', body), 'Area added');
    }
    case 'settings-form': {
      const body = { name: fd.name, tagline: fd.tagline, phone: fd.phone, email: fd.email, address: fd.address, opening_time: fd.opening_time, closing_time: fd.closing_time,
        min_delivery_order: num(fd.min_delivery_order), slot_minutes: num(fd.slot_minutes), max_orders_per_slot: num(fd.max_orders_per_slot) };
      Object.keys(body).forEach((k) => body[k] === undefined && delete body[k]);
      busy(btn, true);
      try { await api.patch('/admin/settings', body); toast('Settings saved'); } catch (x) { showErr(err, x.message); }
      return busy(btn, false);
    }
    case 'rules-form': {
      busy(btn, true);
      try {
        for (const i of f.querySelectorAll('input[data-stage]')) await api.patch(`/admin/refund-rules/${encodeURIComponent(i.dataset.stage)}`, { refund_percent: Number(i.value) });
        toast('Percentages saved');
      } catch (x) { showErr($('#rules-err'), x.message); }
      return busy(btn, false);
    }
    case 'staff-form': return save(btn, err, () => api.post('/admin/staff', { full_name: fd.full_name, email: fd.email, role: fd.role, password: fd.password }), 'Account created');
    default:
  }
});

start();
