#!/usr/bin/env bash
# Plateful batch 6: "You may also like" suggestions. Run from ~/plateful.
set -e
[ -d server ] && [ -d client ] || { echo "Run this from inside ~/plateful (the folder that has server/ and client/ in it)."; exit 1; }
cat > server/src/routes/suggestions.js <<'PLATEFUL_EOF'
// "You may also like": suggestions worked out from past orders.
//   1. items often bought together with what is in the cart
//   2. the customer's own favourites (when logged in)
//   3. what is selling best in the last 30 days
// The browser checks which of these are on today's menu, so this route only says what and why.
const express = require('express');
const { query } = require('../db');
const { getRestaurant } = require('../util');

const router = express.Router();
const SOLD = "o.status IN ('placed','accepted','preparing','ready','out_for_delivery','delivered','collected')";

router.get('/suggestions', async (req, res) => {
  const r = await getRestaurant();
  if (!r) return res.json({ suggestions: [] });
  const cart = String(req.query.cart || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 30);
  const seen = new Set(cart);
  const out = [];
  const add = (rows, reason) => {
    for (const row of rows) {
      if (seen.has(row.item_id)) continue;
      seen.add(row.item_id);
      out.push({ itemId: row.item_id, reason });
    }
  };

  if (cart.length) {
    const together = await query(
      `SELECT b.item_id, count(DISTINCT a.order_id)::int AS n
       FROM order_items a
       JOIN order_items b ON b.order_id = a.order_id AND b.item_id <> a.item_id
       JOIN orders o ON o.id = a.order_id
       WHERE o.restaurant_id = $2 AND ${SOLD} AND a.item_id = ANY($1) AND NOT (b.item_id = ANY($1))
       GROUP BY b.item_id ORDER BY n DESC, b.item_id LIMIT 8`, [cart, r.id]);
    add(together.rows, 'Often ordered together');
  }

  if (req.user && req.user.role === 'customer') {
    const mine = await query(
      `SELECT i.item_id, sum(i.quantity)::int AS n
       FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.customer_id = $1 AND ${SOLD}
       GROUP BY i.item_id ORDER BY n DESC, i.item_id LIMIT 6`, [req.user.id]);
    add(mine.rows, 'You order this a lot');
  }

  const popular = await query(
    `SELECT i.item_id, sum(i.quantity)::int AS n
     FROM order_items i JOIN orders o ON o.id = i.order_id
     WHERE o.restaurant_id = $1 AND ${SOLD} AND o.created_at > now() - interval '30 days'
     GROUP BY i.item_id ORDER BY n DESC, i.item_id LIMIT 8`, [r.id]);
  add(popular.rows, 'Popular right now');

  res.json({ suggestions: out.slice(0, 10) });
});

module.exports = router;
PLATEFUL_EOF
cat > server/test/suggestions.test.js <<'PLATEFUL_EOF'
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const db = require('../src/db');

const app = createApp();
const EMAIL = `test-sugg-${Date.now()}@plateful.test`;
const fx = {};

async function cleanup() {
  const mine = "SELECT id FROM orders WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'test-sugg-%@plateful.test')";
  await db.query(`DELETE FROM orders WHERE id IN (${mine})`);
  if (fx.items) await db.query('DELETE FROM menu_items WHERE id = ANY($1)', [fx.items]);
  await db.query("DELETE FROM users WHERE email LIKE 'test-sugg-%@plateful.test'");
}

async function order(customer, itemIds) {
  const o = await db.query(
    "INSERT INTO orders (restaurant_id, customer_id, order_type, status, subtotal, total, placed_at) VALUES ($1,$2,'pickup','delivered',10,10,now()) RETURNING id",
    [fx.rid, customer]);
  for (const id of itemIds) {
    await db.query("INSERT INTO order_items (order_id, item_id, item_name, unit_price, quantity, line_total) VALUES ($1,$2,'x',10,1,10)", [o.rows[0].id, id]);
  }
}

test.before(async () => {
  await cleanup();
  fx.rid = (await db.query('SELECT id FROM restaurants ORDER BY id LIMIT 1')).rows[0].id;
  const cat = (await db.query('SELECT id FROM categories WHERE restaurant_id = $1 LIMIT 1', [fx.rid])).rows[0].id;
  const mk = async (n) => (await db.query('INSERT INTO menu_items (restaurant_id, category_id, name, price) VALUES ($1,$2,$3,10) RETURNING id', [fx.rid, cat, n])).rows[0].id;
  fx.main = await mk('TEST Main');
  fx.side = await mk('TEST Side');
  fx.other = await mk('TEST Other');
  fx.items = [fx.main, fx.side, fx.other];
  fx.agent = request.agent(app);
  const reg = await fx.agent.post('/api/auth/register').send({ full_name: 'Sugg Test', email: EMAIL, password: 'Passw0rd!x' });
  fx.customer = reg.body.user.id;
  // Main and Side are bought together three times; Other is bought alone once.
  await order(fx.customer, [fx.main, fx.side]);
  await order(fx.customer, [fx.main, fx.side]);
  await order(fx.customer, [fx.main, fx.side]);
  await order(fx.customer, [fx.other]);
});

test.after(async () => { await cleanup(); await db.pool.end(); });

test('suggests what is often ordered together with the cart', async () => {
  const res = await request(app).get(`/api/suggestions?cart=${fx.main}`);
  assert.equal(res.status, 200);
  const first = res.body.suggestions.find((s) => s.itemId === fx.side);
  assert.ok(first, 'the side should be suggested');
  assert.equal(first.reason, 'Often ordered together');
});

test('never suggests something that is already in the cart', async () => {
  const res = await request(app).get(`/api/suggestions?cart=${fx.main},${fx.side}`);
  assert.equal(res.body.suggestions.some((s) => [fx.main, fx.side].includes(s.itemId)), false);
});

test('a logged-in customer gets their own favourites first', async () => {
  const res = await fx.agent.get('/api/suggestions');
  assert.equal(res.status, 200);
  assert.equal(res.body.suggestions[0].reason, 'You order this a lot');
  assert.ok([fx.main, fx.side].includes(res.body.suggestions[0].itemId));
});

test('a visitor gets popular items, and junk in the cart list is ignored', async () => {
  const res = await request(app).get('/api/suggestions?cart=abc,-1,;drop');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.suggestions));
  assert.ok(res.body.suggestions.every((s) => s.reason === 'Popular right now'));
});
PLATEFUL_EOF
cat > client/css/app.css <<'PLATEFUL_EOF'
:root {
  --ink: #10261c;
  --ink-2: #2b4034;
  --muted: #5c6e62;
  --paper: #f4f6f0;
  --surface: #ffffff;
  --line: #dce3d6;
  --chilli: #b4231a;
  --chilli-dark: #8c1912;
  --chilli-tint: #f8e4e1;
  --maize: #f0b323;
  --maize-tint: #fbf0ce;
  --leaf: #1e7a46;
  --leaf-tint: #ddf0e3;
  --amber: #8a5300;
  --amber-tint: #fbe9cc;
  --radius: 14px;
  --radius-sm: 10px;
  --font-display: "Bricolage Grotesque", "Trebuchet MS", system-ui, sans-serif;
  --font-body: "Figtree", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color-scheme: light;
}

* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font: 400 16px/1.5 var(--font-body);
  min-height: 100vh;
  padding-bottom: calc(96px + env(safe-area-inset-bottom));
}
h1, h2, h3, h4 { font-family: var(--font-display); line-height: 1.15; margin: 0; letter-spacing: -0.01em; }
p { margin: 0; }
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
a { color: var(--chilli); }
img { max-width: 100%; }
[hidden] { display: none !important; }

:focus-visible { outline: 3px solid var(--maize); outline-offset: 2px; border-radius: 6px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.wrap { max-width: 720px; margin: 0 auto; padding: 0 16px; }

/* ---------- top bar and the chitenge band ---------- */
.top {
  position: sticky; top: 0; z-index: 30;
  background: var(--paper);
  border-bottom: 1px solid var(--line);
}
.top .wrap { display: flex; align-items: center; justify-content: space-between; height: 56px; }
.logo {
  font-family: var(--font-display); font-weight: 800; font-size: 24px; letter-spacing: -0.03em;
  color: var(--chilli); text-decoration: none; display: inline-flex; align-items: center; gap: 8px;
}
.logo-mark {
  width: 26px; height: 26px; border-radius: 50%; background: var(--chilli); position: relative; flex: none;
  box-shadow: inset 0 0 0 4px var(--chilli), inset 0 0 0 7px var(--maize);
}
.account-btn {
  border: 1.5px solid var(--ink); background: transparent; border-radius: 999px;
  padding: 7px 14px; font-weight: 600; font-size: 14px; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.account-btn:hover { background: var(--ink); color: var(--paper); }

.band {
  height: 14px;
  background:
    linear-gradient(135deg, var(--maize) 25%, transparent 25%) -9px 0 / 18px 14px,
    linear-gradient(225deg, var(--maize) 25%, transparent 25%) -9px 0 / 18px 14px,
    linear-gradient(315deg, var(--maize) 25%, transparent 25%) 0 0 / 18px 14px,
    linear-gradient(45deg, var(--maize) 25%, var(--ink) 25%) 0 0 / 18px 14px;
}

/* ---------- menu page ---------- */
.hero { padding: 28px 0 8px; }
.hero h1 { font-size: clamp(34px, 9vw, 52px); font-weight: 800; letter-spacing: -0.035em; max-width: 12ch; }
.hero .sub { margin-top: 10px; color: var(--muted); max-width: 46ch; }
.pill {
  display: inline-flex; align-items: center; gap: 8px; border-radius: 999px; padding: 5px 12px 5px 10px;
  font-size: 14px; font-weight: 600; margin-bottom: 14px;
}
.pill::before { content: ""; width: 9px; height: 9px; border-radius: 50%; background: currentColor; }
.pill.open { background: var(--leaf-tint); color: var(--leaf); }
.pill.closed { background: var(--amber-tint); color: var(--amber); }

.when-row {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 18px 0 6px;
  padding: 12px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
}
.when-row label { font-weight: 600; }
.when-row select { flex: 1; min-width: 150px; }

.chips {
  position: sticky; top: 56px; z-index: 20; background: var(--paper);
  border-bottom: 1px solid var(--line); margin-top: 14px;
}
.chips .wrap { display: flex; gap: 8px; overflow-x: auto; padding-top: 10px; padding-bottom: 10px; scrollbar-width: none; }
.chips .wrap::-webkit-scrollbar { display: none; }
.chip {
  flex: none; border: 1.5px solid var(--line); background: var(--surface); border-radius: 999px;
  padding: 7px 14px; font-weight: 600; font-size: 14px; text-decoration: none; color: var(--ink);
}
.chip:hover { border-color: var(--ink); }

.cat { scroll-margin-top: 120px; padding-top: 26px; }
.cat h2 { font-size: 24px; font-weight: 700; margin-bottom: 4px; }

.item {
  display: grid; grid-template-columns: 76px 1fr auto; gap: 14px; align-items: center;
  padding: 14px 0; border-bottom: 1px solid var(--line); cursor: pointer;
}
.item:last-child { border-bottom: 0; }
.item h3 { font-size: 17px; font-weight: 700; letter-spacing: 0; }
.item .desc { color: var(--muted); font-size: 14px; margin-top: 2px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.item .meta { margin-top: 6px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.price { font-family: var(--font-display); font-weight: 700; font-size: 17px; }
.flag { font-size: 12.5px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: var(--maize-tint); color: var(--amber); }
.flag.out { background: var(--chilli-tint); color: var(--chilli-dark); }
.item.off { cursor: default; }
.item.off .tile, .item.off h3, .item.off .desc { opacity: 0.45; }

.tile {
  width: 76px; height: 76px; border-radius: var(--radius-sm); display: grid; place-items: center; font-size: 34px;
  background-color: var(--tone, var(--maize-tint)); position: relative; overflow: hidden;
}
.tile::after {
  content: ""; position: absolute; inset: 0; opacity: 0.55;
  background: repeating-linear-gradient(135deg, transparent 0 9px, var(--tone-line, rgba(0,0,0,.06)) 9px 11px);
}
.tile span { position: relative; z-index: 1; }
.tile img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 2; }
.tone-0 { --tone: #fbe3df; --tone-line: rgba(180,35,26,.18); }
.tone-1 { --tone: #fbf0ce; --tone-line: rgba(240,179,35,.4); }
.tone-2 { --tone: #dff0e4; --tone-line: rgba(30,122,70,.2); }
.tone-3 { --tone: #e6e9f6; --tone-line: rgba(70,80,160,.18); }
.tone-4 { --tone: #fde8d6; --tone-line: rgba(200,110,30,.22); }
.tone-5 { --tone: #f1e1ee; --tone-line: rgba(150,60,130,.18); }

.add {
  width: 40px; height: 40px; border-radius: 50%; border: 0; background: var(--chilli); color: #fff;
  font-size: 24px; line-height: 1; font-weight: 600; display: grid; place-items: center;
}
.add:hover { background: var(--chilli-dark); }
.add:disabled { background: var(--line); color: var(--muted); cursor: not-allowed; }

/* ---------- cart bar ---------- */
.cartbar {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 40; padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
  background: linear-gradient(to top, var(--paper) 70%, rgba(244,246,240,0));
  pointer-events: none;
}
.cartbar-inner {
  pointer-events: auto; max-width: 720px; margin: 0 auto; background: var(--ink); color: #fff; border: 0; width: 100%;
  border-radius: var(--radius); padding: 14px 18px; display: flex; align-items: center; justify-content: space-between; gap: 12px;
  text-align: left; box-shadow: 0 8px 24px rgba(16,38,28,.25);
}
.cartbar-inner strong { font-family: var(--font-display); font-size: 18px; }
.cartbar-inner .go { background: var(--maize); color: var(--ink); font-weight: 700; padding: 8px 16px; border-radius: 999px; }

/* ---------- buttons and forms ---------- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 0; border-radius: 999px;
  padding: 13px 22px; font-weight: 700; font-size: 16px; background: var(--chilli); color: #fff; text-decoration: none;
}
.btn:hover { background: var(--chilli-dark); }
.btn.block { width: 100%; }
.btn.ghost { background: transparent; color: var(--ink); border: 1.5px solid var(--ink); }
.btn.ghost:hover { background: var(--ink); color: #fff; }
.btn.quiet { background: transparent; color: var(--chilli); padding: 10px 6px; }
.btn.quiet:hover { background: transparent; text-decoration: underline; }
.btn:disabled { background: var(--line); color: var(--muted); cursor: not-allowed; border-color: var(--line); }

.field { display: grid; gap: 6px; margin-top: 14px; }
.field > label, .field > .label { font-weight: 600; font-size: 15px; }
.hint { color: var(--muted); font-size: 13.5px; }
input[type=text], input[type=email], input[type=tel], input[type=password], input[type=number], input[type=time], select, textarea {
  width: 100%; padding: 12px 14px; border: 1.5px solid var(--line); border-radius: var(--radius-sm); background: var(--surface);
}
input:focus, select:focus, textarea:focus { border-color: var(--ink); outline: none; box-shadow: 0 0 0 3px var(--maize); }
textarea { min-height: 76px; resize: vertical; }

.seg { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1.5px solid var(--ink); border-radius: 999px; overflow: hidden; }
.seg label { text-align: center; padding: 10px 8px; font-weight: 700; cursor: pointer; }
.seg input { position: absolute; opacity: 0; pointer-events: none; }
.seg input:checked + span { background: var(--ink); color: #fff; }
.seg span { display: block; margin: -10px -8px; padding: 10px 8px; }
.seg input:focus-visible + span { outline: 3px solid var(--maize); outline-offset: -3px; }

.alert { padding: 12px 14px; border-radius: var(--radius-sm); font-weight: 500; margin-top: 14px; }
.alert.error { background: var(--chilli-tint); color: var(--chilli-dark); }
.alert.warn { background: var(--amber-tint); color: var(--amber); }
.alert.ok { background: var(--leaf-tint); color: var(--leaf); }

/* ---------- page sections ---------- */
.page { padding-top: 22px; }
.page h1 { font-size: 32px; font-weight: 800; letter-spacing: -0.03em; }
.back { display: inline-block; margin-bottom: 10px; color: var(--muted); text-decoration: none; font-weight: 600; }
.back:hover { color: var(--ink); }
.block-box { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 16px; margin-top: 16px; }
.block-box h2 { font-size: 19px; font-weight: 700; margin-bottom: 4px; }

.line-item { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; padding: 12px 0; border-bottom: 1px solid var(--line); align-items: center; }
.line-item:last-child { border-bottom: 0; }
.line-item .nm { font-weight: 600; }
.line-item .opts { color: var(--muted); font-size: 13.5px; grid-column: 1; }
.stepper { display: inline-flex; align-items: center; border: 1.5px solid var(--line); border-radius: 999px; background: var(--surface); }
.stepper button { width: 34px; height: 34px; border: 0; background: transparent; font-size: 20px; border-radius: 50%; }
.stepper button:hover { background: var(--line); }
.stepper output { min-width: 26px; text-align: center; font-weight: 700; }

.totals { display: grid; gap: 6px; margin-top: 8px; }
.totals div { display: flex; justify-content: space-between; }
.totals .grand { font-family: var(--font-display); font-weight: 800; font-size: 22px; border-top: 1px solid var(--line); padding-top: 10px; margin-top: 4px; }

.rules { display: grid; gap: 4px; margin: 8px 0 0; padding: 0; list-style: none; font-size: 14.5px; }
.rules li { display: flex; justify-content: space-between; gap: 12px; padding: 5px 0; border-bottom: 1px dashed var(--line); }
.rules li:last-child { border-bottom: 0; }
.rules b { font-family: var(--font-display); white-space: nowrap; }

.methods { display: grid; gap: 10px; margin-top: 12px; }
.method { position: relative; }
.method input { position: absolute; opacity: 0; pointer-events: none; }
.method .card {
  display: flex; align-items: center; gap: 12px; padding: 14px; border: 1.5px solid var(--line); border-radius: var(--radius-sm);
  background: var(--surface); cursor: pointer; font-weight: 600;
}
.method input:checked + .card { border-color: var(--ink); box-shadow: 0 0 0 3px var(--maize); }
.method input:disabled + .card { opacity: 0.55; cursor: not-allowed; }
.method input:focus-visible + .card { outline: 3px solid var(--maize); }
.method small { display: block; font-weight: 400; color: var(--muted); }
.dot { width: 34px; height: 34px; border-radius: 50%; flex: none; display: grid; place-items: center; font-weight: 800; font-size: 13px; color: #fff; }
.dot.mtn { background: #f2b200; color: #10261c; }
.dot.airtel { background: #d4201c; }
.dot.zamtel { background: #1c9b3e; }
.dot.card { background: var(--ink); }
.dot.cash { background: var(--ink-2); }

details.demo { margin-top: 16px; background: var(--maize-tint); border-radius: var(--radius-sm); padding: 12px 14px; }
details.demo summary { cursor: pointer; font-weight: 700; }
details.demo ul { margin: 8px 0 0; padding-left: 20px; }

.countdown { font-family: var(--font-display); font-weight: 800; font-variant-numeric: tabular-nums; }

/* ---------- order tracking: the one dark panel ---------- */
.track { background: var(--ink); color: #fff; border-radius: var(--radius); padding: 22px 18px 20px; margin-top: 8px; overflow: hidden; }
.track .no { color: #b8c9bd; font-weight: 600; }
.track h1 { color: #fff; font-size: clamp(34px, 10vw, 56px); font-weight: 800; letter-spacing: -0.04em; margin-top: 6px; }
.track .eta { margin-top: 10px; font-size: 18px; color: var(--maize); font-weight: 600; }
.bar { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 5px; margin-top: 20px; }
.bar i { height: 8px; border-radius: 4px; background: rgba(255,255,255,.18); }
.bar i.done { background: var(--maize); }
.bar i.now { background: var(--maize); animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: 0.45; } }
.track.bad { background: var(--chilli-dark); }
.track.bad .eta { color: #fff; }

.timeline { list-style: none; padding: 0; margin: 4px 0 0; }
.timeline li { display: grid; grid-template-columns: 22px 1fr auto; gap: 10px; padding: 8px 0; position: relative; color: var(--muted); }
.timeline li::before { content: ""; width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--line); background: var(--surface); margin: 6px 0 0 3px; }
.timeline li.done { color: var(--ink); }
.timeline li.done::before { background: var(--leaf); border-color: var(--leaf); }
.timeline li.now { color: var(--ink); font-weight: 700; }
.timeline li.now::before { background: var(--maize); border-color: var(--ink); }
.timeline time { font-size: 14px; }

.badge { display: inline-block; font-size: 13px; font-weight: 700; padding: 3px 10px; border-radius: 999px; background: var(--line); }
.badge.live { background: var(--maize-tint); color: var(--amber); }
.badge.good { background: var(--leaf-tint); color: var(--leaf); }
.badge.bad { background: var(--chilli-tint); color: var(--chilli-dark); }

.order-row { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; padding: 14px 0; border-bottom: 1px solid var(--line); text-decoration: none; color: inherit; }
.order-row:last-child { border-bottom: 0; }
.order-row .no { font-family: var(--font-display); font-weight: 700; }
.order-row .sub { color: var(--muted); font-size: 14px; }
.order-row .end { text-align: right; }

.empty { text-align: center; padding: 48px 12px; color: var(--muted); }
.empty h2 { color: var(--ink); font-size: 22px; margin-bottom: 6px; }
.empty .btn { margin-top: 16px; }

.skeleton { height: 76px; border-radius: var(--radius-sm); background: linear-gradient(90deg, #e8ede3 25%, #f1f4ed 50%, #e8ede3 75%) 0 0 / 200% 100%; animation: shimmer 1.4s infinite; margin: 14px 0; }
@keyframes shimmer { to { background-position: -200% 0; } }

footer.foot { margin-top: 40px; padding: 20px 0 8px; color: var(--muted); font-size: 13.5px; border-top: 1px solid var(--line); }
footer.foot a { color: var(--muted); }

/* ---------- sheet (item options, sign in, account) ---------- */
.overlay { position: fixed; inset: 0; z-index: 60; background: rgba(16,38,28,.55); display: flex; align-items: flex-end; justify-content: center; animation: fade .18s ease-out; }
.sheet {
  width: 100%; max-width: 560px; max-height: 92vh; overflow: auto; background: var(--paper); border-radius: 22px 22px 0 0;
  padding: 20px 18px calc(22px + env(safe-area-inset-bottom)); animation: rise .22s ease-out;
}
@keyframes fade { from { opacity: 0; } }
@keyframes rise { from { transform: translateY(40px); opacity: 0; } }
.sheet-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.sheet-head h2 { font-size: 24px; font-weight: 800; }
.x { border: 0; background: var(--line); width: 36px; height: 36px; border-radius: 50%; font-size: 20px; flex: none; }
.opt { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); cursor: pointer; }
.opt input { width: 22px; height: 22px; accent-color: var(--chilli); }
.opt span:last-child { margin-left: auto; font-weight: 600; }
.tabs { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 2px solid var(--line); margin-top: 16px; }
.tabs button { border: 0; background: none; padding: 10px; font-weight: 700; color: var(--muted); border-bottom: 3px solid transparent; margin-bottom: -2px; }
.tabs button[aria-selected=true] { color: var(--ink); border-color: var(--chilli); }

#toast {
  position: fixed; left: 50%; bottom: calc(100px + env(safe-area-inset-bottom)); transform: translateX(-50%); z-index: 90;
  background: var(--ink); color: #fff; padding: 11px 18px; border-radius: 999px; font-weight: 600; max-width: 90vw;
  opacity: 0; pointer-events: none; transition: opacity .2s;
}
#toast.show { opacity: 1; }

.spin { width: 16px; height: 16px; border-radius: 50%; border: 3px solid rgba(255,255,255,.4); border-top-color: #fff; animation: spin .8s linear infinite; display: inline-block; }
@keyframes spin { to { transform: rotate(360deg); } }

@media (min-width: 720px) {
  .overlay { align-items: center; }
  .sheet { border-radius: 22px; }
  .hero { padding-top: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}

/* ---------- suggestions ---------- */
.picks { padding-top: 22px; }
.picks h2 { font-size: 20px; font-weight: 700; }
.pick-row { display: flex; gap: 12px; overflow-x: auto; padding: 12px 2px 6px; margin: 0 -16px; padding-left: 16px; padding-right: 16px; scrollbar-width: none; scroll-snap-type: x proximity; }
.pick-row::-webkit-scrollbar { display: none; }
.pick { flex: none; width: 112px; cursor: pointer; scroll-snap-align: start; }
.pick .tile { width: 112px; height: 112px; font-size: 44px; }
.pick .pn { font-weight: 700; font-size: 14.5px; line-height: 1.25; margin-top: 8px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.pick .pp { color: var(--muted); font-weight: 600; font-size: 14px; }
PLATEFUL_EOF
cat > client/js/app.js <<'PLATEFUL_EOF'
import { api, ApiError } from './api.js';
import {
  esc, money, plural, store, uuid, todayLusaka, addDays, fmtDate, fmtDateTime, fmtTime, toMin, hhmm,
} from './util.js';

const $ = (sel) => document.querySelector(sel);
const app = $('#app');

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
];

async function route() {
  stopTimers();
  closeSheet();
  renderCartBar();
  const path = location.hash.replace(/^#/, '') || '/';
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
// Placeholder pictures until the restaurant uploads photos: an emoji picked from the dish name.
const EMOJI = [
  [/chicken|wings|drumstick/i, '🍗'], [/beef|steak|goat|ribs|stew|nshima|sadza/i, '🍲'], [/fish|bream|kapenta|tilapia/i, '🐟'],
  [/chips|fries/i, '🍟'], [/burger/i, '🍔'], [/pizza/i, '🍕'], [/rice|biryani|pilau/i, '🍚'], [/salad|veg|rape|bean/i, '🥗'],
  [/egg|breakfast|omelette/i, '🍳'], [/cake|pie|dessert|ice|brownie|donut/i, '🍰'], [/juice|soda|water|coke|fanta|sprite/i, '🥤'],
  [/beer|lager|mosi|chiller|wine/i, '🍺'], [/tea|coffee/i, '☕'], [/samosa|roll|wrap|sandwich/i, '🥪'],
];
function tileFor(item, idx) {
  const n = (item.id * 7 + idx) % 6;
  const hit = EMOJI.find(([re]) => re.test(item.name));
  const e = hit ? hit[1] : '🍽️';
  const img = item.imageUrl ? `<img src="${esc(item.imageUrl)}" alt="" loading="lazy">` : '';
  return `<div class="tile tone-${n}"><span aria-hidden="true">${e}</span>${img}</div>`;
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
          <select id="date" data-change="date">${choices.map((c) => `<option value="${c.date}" ${c.date === S.date ? 'selected' : ''}>${c.label}</option>`).join('')}</select>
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
      <footer class="foot">${esc(r.name)} · ${esc(r.address || 'Lusaka')} · <a href="tel:${esc(r.phone || '')}">${esc(r.phone || '')}</a></footer>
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
    <div class="sheet-head"><h2>${esc(it.name)}</h2><button class="x" type="button" data-action="close-sheet" aria-label="Close">×</button></div>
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
    <select id="slot" data-change="slot" aria-label="When">
      ${canAsap ? `<option value="asap" ${c.slot === 'asap' ? 'selected' : ''}>As soon as possible</option>` : ''}
      ${slots.map((s) => `<option value="${s.iso}" ${c.slot === s.iso ? 'selected' : ''}>${isToday ? 'Today' : fmtDate(date)} at ${s.label}</option>`).join('')}
    </select>` : `<p class="alert warn">No time slots are left for ${isToday ? 'today' : esc(fmtDate(date))}. <a href="#/" data-action="back-menu">Choose another day</a>.</p>`;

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
        ` : `<p class="hint" style="margin-top:10px">Collect from ${esc(r.address || 'the restaurant')}. You can pay with mobile money or cash when you collect.</p>`}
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
  { id: 'card', name: 'Card', cls: 'card', mark: '▭', soon: true, sub: 'Visa or Mastercard. Coming soon.' },
  { id: 'cash', name: 'Cash on pickup', cls: 'cash', mark: 'K', pickupOnly: true, sub: 'Pay when you collect' },
];

async function payPage(id) {
  if (needLogin('orders')) { app.innerHTML = ''; return; }
  const { order } = await api.get('/orders/' + id);
  if (order.status !== 'pending_payment') { location.hash = `#/order/${order.id}`; return; }
  const pick = store.get('pf.method', 'mtn');
  const methods = METHODS.filter((m) => !m.pickupOnly || order.orderType === 'pickup');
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
    await api.post(`/orders/${id}/pay`, body);
    toast('Payment received');
    location.hash = `#/order/${id}`;
  } catch (e) {
    busy(btn, false);
    store.remove(keyName); // a failed try can be repeated with a fresh key
    showErr(err, e.message);
    if (e.status === 409 || e.status === 404) setTimeout(() => { location.hash = `#/order/${id}`; }, 1500);
  }
}

// ---------------------------------------------------------------- order tracking
const STEPS = {
  delivery: [['placed', 'Order received'], ['accepted', 'Accepted'], ['preparing', 'Being cooked'], ['ready', 'Ready'], ['out_for_delivery', 'On the way'], ['delivered', 'Delivered']],
  pickup: [['placed', 'Order received'], ['accepted', 'Accepted'], ['preparing', 'Being cooked'], ['ready', 'Ready to collect'], ['collected', 'Collected']],
};
const HEADLINE = {
  pending_payment: 'Waiting for payment',
  placed: 'Order received', accepted: 'Accepted', preparing: 'Cooking now', ready: 'Ready',
  out_for_delivery: 'On the way', delivered: 'Delivered', collected: 'Collected',
  cancelled: 'Cancelled', failed_delivery: 'Delivery failed',
};
const ACTIVE = ['pending_payment', 'placed', 'accepted', 'preparing', 'ready', 'out_for_delivery'];
const CANCELLABLE = ['pending_payment', 'placed', 'accepted', 'preparing'];

function badgeFor(status) {
  const cls = status === 'delivered' || status === 'collected' ? 'good' : status === 'cancelled' || status === 'failed_delivery' ? 'bad' : 'live';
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
  const idx = steps.findIndex(([k]) => k === o.status);
  const bad = o.status === 'cancelled' || o.status === 'failed_delivery';
  const eta = o.scheduledFor ? `Scheduled for ${fmtDateTime(o.scheduledFor)}`
    : o.estimatedReadyAt && ['placed', 'accepted', 'preparing'].includes(o.status) ? `Ready around ${fmtTime(o.estimatedReadyAt)}`
    : o.status === 'ready' ? (o.orderType === 'pickup' ? 'Come and collect it' : 'Waiting for a rider')
    : o.status === 'out_for_delivery' ? 'Your rider is on the way' : '';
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
      ${timeline ? `<div class="block-box"><h2>Progress</h2>${timeline}</div>` : ''}
      <div class="block-box"><h2>Your food</h2>
        <div class="totals" style="margin-top:8px">
          ${o.items.map((i) => `<div><span>${i.quantity} × ${esc(i.name)}${i.options && i.options.length ? `<br><span class="hint">${esc(i.options.map((x) => x.name || x).join(', '))}</span>` : ''}</span><span>${money(i.lineTotal)}</span></div>`).join('')}
          ${o.deliveryFee ? `<div><span>Delivery${o.zone ? ' · ' + esc(o.zone.name) : ''}</span><span>${money(o.deliveryFee)}</span></div>` : ''}
          <div class="grand"><span>Total</span><span>${money(o.total)}</span></div>
        </div>
        ${o.payment ? `<p class="hint" style="margin-top:10px">Paid with ${esc(String(o.payment.method).toUpperCase())}${o.payment.reference ? ' · ref ' + esc(o.payment.reference) : ''}</p>` : ''}
        ${o.deliveryAddress ? `<p class="hint" style="margin-top:6px">To: ${esc(o.deliveryAddress)}</p>` : ''}
      </div>
      ${canCancel ? `<div class="block-box"><h2>Need to cancel?</h2>
        <p class="hint" style="margin-top:4px">${rule ? `If you cancel now you get <b>${rule.refundPercent}%</b> back.` : 'You have not paid yet, so nothing is charged.'}</p>
        <button class="btn ghost block" style="margin-top:12px" type="button" data-action="cancel-open" data-id="${o.id}" data-pct="${rule ? rule.refundPercent : ''}">Cancel order</button></div>` : ''}
      ${!ACTIVE.includes(o.status) ? `<div style="margin-top:18px"><a class="btn block" href="#/">Order again</a></div>` : ''}
    </div>`;
}
const sig = (o) => [o.status, o.estimatedReadyAt, o.history.length, o.refund && o.refund.refundAmount].join('|');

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
      ${login ? '' : `<div class="field"><label for="ph">Phone</label><input id="ph" name="phone" type="tel" autocomplete="tel" placeholder="0971234567"></div>`}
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
      ${staff ? `<a class="btn block" href="${staffHome(S.user.role)}">Open the ${esc(S.user.role)} screen</a>` : '<a class="btn block" href="#/orders" data-action="close-sheet">My orders</a>'}
      <button class="btn ghost block" type="button" data-action="logout">Log out</button>
    </div>`);
}

async function logout() {
  try { await api.post('/auth/logout'); } catch (e) { /* ignore */ }
  S.user = null; renderAccount(); closeSheet(); toast('Logged out');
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
PLATEFUL_EOF

python3 - <<'PY'
p = 'server/src/app.js'
s = open(p).read()
if 'suggestionRoutes' not in s:
    s = s.replace("const orderRoutes = require('./routes/orders');", "const orderRoutes = require('./routes/orders');\nconst suggestionRoutes = require('./routes/suggestions');", 1)
    s = s.replace("  app.use('/api', publicRoutes);", "  app.use('/api', publicRoutes);\n  app.use('/api', suggestionRoutes);", 1)
    open(p, 'w').write(s)
    print('suggestions route connected')
else:
    print('suggestions route already connected')
PY
cd server && node --check src/app.js && node --check src/routes/suggestions.js && echo "OK"
echo "Run the tests:  npm test   then restart the server (npm run dev) and refresh the site."
