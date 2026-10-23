#!/usr/bin/env bash
# Plateful batch 7: card payments through Stripe (test mode). Run from ~/plateful.
set -e
[ -d server ] && [ -d client ] || { echo "Run this from inside ~/plateful (the folder that has server/ and client/ in it)."; exit 1; }
cat > server/migrations/003_card_payments.sql <<'PLATEFUL_EOF'
-- Card payments through Stripe: remember the Stripe payment id, needed to refund the card later.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_payment_ref TEXT;
PLATEFUL_EOF
cat > server/src/services/stripe.js <<'PLATEFUL_EOF'
// Card payments through Stripe Checkout (Stripe's own hosted payment page), in TEST mode.
// Plateful never sees or stores card numbers: the customer types them on Stripe's page.
// This file talks to Stripe's API directly, so no extra package is needed.
const crypto = require('crypto');
const { HttpError } = require('../errors');

const API = 'https://api.stripe.com/v1';

// Settings are read when used, so they follow whatever is in .env.
const settings = () => ({
  key: process.env.STRIPE_SECRET_KEY || '',
  currency: (process.env.STRIPE_CURRENCY || 'usd').toLowerCase(),
  zmwPerUnit: Number(process.env.STRIPE_ZMW_PER_UNIT) || 25, // demo exchange rate: kwacha per 1 unit of the Stripe currency
  appUrl: (process.env.APP_URL || 'http://localhost:4000').replace(/\/$/, ''),
});

// On only when a key is set. A live key is refused unless STRIPE_ALLOW_LIVE=true, so a test project never charges real money.
function enabled() {
  const { key } = settings();
  if (key.startsWith('sk_test_')) return true;
  return key.startsWith('sk_live_') && process.env.STRIPE_ALLOW_LIVE === 'true';
}

// Kwacha to the smallest unit of the Stripe currency (cents), rounded to the nearest cent.
function toMinor(amountZmw) {
  return Math.round((Number(amountZmw) * 100) / settings().zmwPerUnit);
}

function form(obj, prefix = '') {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') parts.push(...form(v, key));
    else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return parts;
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${settings().key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: method === 'GET' ? undefined : form(body || {}).join('&'),
    });
  } catch (e) {
    throw new HttpError(502, 'Could not reach the card payment service. Please try again.', 'stripe_unreachable');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Stripe error:', data.error && data.error.message);
    throw new HttpError(502, 'The card payment service refused the request. Please try again.', 'stripe_error');
  }
  return data;
}

async function createCheckoutSession({ orderId, orderNo, amount }) {
  const minor = toMinor(amount);
  if (minor < 50) throw new HttpError(400, 'This order is too small to pay by card. Please use mobile money.', 'card_too_small');
  const { currency, appUrl } = settings();
  const s = await call('POST', '/checkout/sessions', {
    mode: 'payment',
    line_items: { 0: { quantity: 1, price_data: { currency, unit_amount: minor, product_data: { name: `Plateful order ${orderNo}` } } } },
    client_reference_id: String(orderId),
    metadata: { order_id: String(orderId) },
    success_url: `${appUrl}/#/card-return/${orderId}`,
    cancel_url: `${appUrl}/#/pay/${orderId}`,
  });
  return { id: s.id, url: s.url };
}

async function retrieveSession(id) {
  return call('GET', `/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`);
}

async function refund({ paymentIntent, amount }) {
  if (!paymentIntent) throw new HttpError(502, 'This card payment cannot be refunded automatically.', 'refund_failed');
  const r = await call('POST', '/refunds', { payment_intent: paymentIntent, amount: toMinor(amount) });
  return { status: 'refunded', refundRef: r.id, amount };
}

// Checks that a webhook really came from Stripe: it signs the body with a secret only you and Stripe know.
function verifyWebhook(rawBody, header, secret, toleranceSeconds = 300, nowMs = Date.now()) {
  if (!rawBody || !header || !secret) return false;
  const parts = String(header).split(',').map((p) => p.split('='));
  const t = (parts.find((p) => p[0] === 't') || [])[1];
  const sigs = parts.filter((p) => p[0] === 'v1').map((p) => p[1]);
  if (!t || !sigs.length || Math.abs(nowMs / 1000 - Number(t)) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

module.exports = { enabled, settings, toMinor, createCheckoutSession, retrieveSession, refund, verifyWebhook };
PLATEFUL_EOF
cat > server/src/services/cardPayments.js <<'PLATEFUL_EOF'
// Card payment flow: start a Stripe Checkout session, then confirm it when the customer comes back
// (and again from Stripe's webhook, which is the safety net if the customer closes the tab).
const cfg = require('../config');
const { query, tx } = require('../db');
const { HttpError } = require('../errors');
const stripe = require('./stripe');
const orders = require('./orders');

async function start(user, orderId) {
  if (!stripe.enabled()) throw new HttpError(501, 'Card payments are not switched on yet.', 'card_unavailable');
  const o = (await query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2', [orderId, user.id])).rows[0];
  if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
  if (o.status !== 'pending_payment') throw new HttpError(409, 'This order is not waiting for payment.', 'not_pending');
  if (Date.now() - o.created_at.getTime() > cfg.paymentWindowMinutes * 60000) {
    throw new HttpError(409, 'The payment time has run out. Please place the order again.', 'expired');
  }
  const session = await stripe.createCheckoutSession({ orderId: o.id, orderNo: o.order_no, amount: o.total });
  await tx(async (c) => {
    const cur = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [o.id])).rows[0];
    if (cur.status !== 'pending_payment') throw new HttpError(409, 'This order is not waiting for payment.', 'not_pending');
    await c.query("UPDATE payments SET status = 'failed', failure_reason = 'Replaced by a new card attempt' WHERE order_id = $1 AND method = 'card' AND status = 'pending'", [o.id]);
    await c.query("INSERT INTO payments (order_id, method, amount, status, provider_ref) VALUES ($1,'card',$2,'pending',$3)", [o.id, o.total, session.id]);
  });
  return { url: session.url };
}

// Asks Stripe whether the session was paid and, if so, places the order. Safe to call many times.
async function settle(sessionId) {
  const pay = (await query("SELECT * FROM payments WHERE provider_ref = $1 AND method = 'card'", [sessionId])).rows[0];
  if (!pay) return null;
  if (pay.status !== 'pending') return pay.order_id;

  const session = await stripe.retrieveSession(sessionId);
  if (session.payment_status !== 'paid') return pay.order_id;
  const intent = session.payment_intent && typeof session.payment_intent === 'object' ? session.payment_intent.id : session.payment_intent;

  let tooLate = false;
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [pay.order_id])).rows[0];
    const p = (await c.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [pay.id])).rows[0];
    if (p.status !== 'pending') return;
    if (o.status === 'pending_payment') {
      await c.query("UPDATE payments SET status = 'paid', paid_at = now(), provider_payment_ref = $2 WHERE id = $1", [p.id, intent]);
      await orders.markPlaced(c, o, o.customer_id, 'Paid by card');
    } else {
      // The customer paid after the payment time ran out and the order was cancelled: give the money back.
      tooLate = true;
      await c.query('UPDATE payments SET provider_payment_ref = $2 WHERE id = $1', [p.id, intent]);
    }
  });
  if (tooLate) {
    await stripe.refund({ paymentIntent: intent, amount: pay.amount });
    await query("UPDATE payments SET status = 'refunded', failure_reason = 'Paid after the order had expired. Refunded in full.' WHERE id = $1", [pay.id]);
  }
  return pay.order_id;
}

// Called when the customer returns from Stripe's page.
async function confirm(user, orderId) {
  const order = await orders.getOrder(user, orderId);
  const pay = (await query("SELECT provider_ref FROM payments WHERE order_id = $1 AND method = 'card' AND status = 'pending' ORDER BY id DESC LIMIT 1", [orderId])).rows[0];
  if (pay && stripe.enabled()) await settle(pay.provider_ref);
  return pay ? orders.getOrder(user, orderId) : order;
}

module.exports = { start, settle, confirm };
PLATEFUL_EOF
cat > server/src/routes/webhooks.js <<'PLATEFUL_EOF'
// Messages sent to us by Stripe. We trust one only after checking its signature.
const express = require('express');
const stripe = require('../services/stripe');
const cardPayments = require('../services/cardPayments');

const router = express.Router();

router.post('/webhooks/stripe', async (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !req.rawBody) return res.status(503).json({ error: 'Webhook is not set up.' });
  if (!stripe.verifyWebhook(req.rawBody.toString('utf8'), req.get('stripe-signature') || '', secret)) {
    return res.status(400).json({ error: 'Bad signature.' });
  }
  const ev = req.body;
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(ev.type)) {
    await cardPayments.settle(ev.data.object.id);
  }
  res.json({ received: true });
});

module.exports = router;
PLATEFUL_EOF
cat > server/test/stripe.test.js <<'PLATEFUL_EOF'
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const db = require('../src/db');
const stripe = require('../src/services/stripe');

const app = createApp();
const realFetch = global.fetch;
const WH_SECRET = 'whsec_test_secret';
const fx = {};
let counter = 0;
let calls = [];
let sessionPaid = true;

const MY_ORDERS = "SELECT id FROM orders WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'test-card-%@plateful.test')";
async function cleanup() {
  await db.query(`DELETE FROM refunds WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM payments WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM stock_log WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM orders WHERE id IN (${MY_ORDERS})`);
  if (fx.item) await db.query('DELETE FROM menu_items WHERE id = $1', [fx.item]);
  await db.query("DELETE FROM audit_log WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'test-card-%@plateful.test')");
  await db.query("DELETE FROM users WHERE email LIKE 'test-card-%@plateful.test'");
}

// A pretend Stripe, so the tests never touch the internet or real money.
function fakeStripe() {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith('https://api.stripe.com/v1')) return realFetch(url, opts);
    const path = u.replace('https://api.stripe.com/v1', '');
    const body = Object.fromEntries(new URLSearchParams(opts.body || ''));
    calls.push({ method: opts.method, path, body });
    const reply = (data) => ({ ok: true, json: async () => data });
    if (opts.method === 'POST' && path === '/checkout/sessions') {
      const id = `cs_test_${++counter}`;
      return reply({ id, url: `https://checkout.stripe.test/${id}` });
    }
    if (opts.method === 'GET' && path.startsWith('/checkout/sessions/')) {
      return reply({ id: path.split('/')[3].split('?')[0], payment_status: sessionPaid ? 'paid' : 'unpaid', payment_intent: { id: 'pi_test_1' } });
    }
    if (opts.method === 'POST' && path === '/refunds') return reply({ id: 're_test_1' });
    return { ok: false, json: async () => ({ error: { message: 'unexpected call' } }) };
  };
}

async function customer() {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/register').send({ full_name: 'Card Tester', email: `test-card-${Date.now()}-${counter++}@plateful.test`, password: 'Passw0rd!x' });
  assert.equal(res.status, 201);
  return agent;
}
const newOrder = async (agent) => (await agent.post('/api/orders').send({ order_type: 'pickup', items: [{ item_id: fx.item, quantity: 1 }] })).body.order;
const payRow = async (orderId) => (await db.query('SELECT * FROM payments WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [orderId])).rows[0];
const orderStatus = async (id) => (await db.query('SELECT status FROM orders WHERE id = $1', [id])).rows[0].status;
const sign = (body, secret = WH_SECRET, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

test.before(async () => {
  await cleanup();
  const r = (await db.query('SELECT * FROM restaurants ORDER BY id LIMIT 1')).rows[0];
  assert.ok(r, 'run "npm run seed" first');
  fx.original = r;
  await db.query("UPDATE restaurants SET opening_time = '00:00', closing_time = '23:59' WHERE id = $1", [r.id]);
  const cat = (await db.query('SELECT id FROM categories WHERE restaurant_id = $1 LIMIT 1', [r.id])).rows[0].id;
  fx.item = (await db.query('INSERT INTO menu_items (restaurant_id, category_id, name, price) VALUES ($1,$2,$3,50) RETURNING id', [r.id, cat, 'TEST Card Dish'])).rows[0].id;
  fx.savedEnv = { k: process.env.STRIPE_SECRET_KEY, w: process.env.STRIPE_WEBHOOK_SECRET, r: process.env.STRIPE_ZMW_PER_UNIT, c: process.env.STRIPE_CURRENCY };
  process.env.STRIPE_ZMW_PER_UNIT = '25';
  process.env.STRIPE_CURRENCY = 'usd';
});

test.after(async () => {
  global.fetch = realFetch;
  for (const [name, v] of [['STRIPE_SECRET_KEY', fx.savedEnv.k], ['STRIPE_WEBHOOK_SECRET', fx.savedEnv.w], ['STRIPE_ZMW_PER_UNIT', fx.savedEnv.r], ['STRIPE_CURRENCY', fx.savedEnv.c]]) {
    if (v === undefined) delete process.env[name]; else process.env[name] = v;
  }
  await db.query('UPDATE restaurants SET opening_time = $2, closing_time = $3 WHERE id = $1', [fx.original.id, fx.original.opening_time, fx.original.closing_time]);
  await cleanup();
  await db.pool.end();
});

test('webhook signatures: only a correctly signed, recent message is accepted', () => {
  const body = '{"type":"x"}';
  assert.equal(stripe.verifyWebhook(body, sign(body), WH_SECRET), true);
  assert.equal(stripe.verifyWebhook(body + ' ', sign(body), WH_SECRET), false, 'changed body');
  assert.equal(stripe.verifyWebhook(body, sign(body, 'whsec_other'), WH_SECRET), false, 'wrong secret');
  assert.equal(stripe.verifyWebhook(body, sign(body, WH_SECRET, Math.floor(Date.now() / 1000) - 3600), WH_SECRET), false, 'too old');
  assert.equal(stripe.verifyWebhook(body, '', WH_SECRET), false);
});

test('kwacha are converted to cents at the demo rate', () => {
  assert.equal(stripe.toMinor(190), 760); // K190 / 25 = $7.60
  assert.equal(stripe.toMinor(50), 200);
});

test('a live Stripe key is refused unless it is explicitly allowed', () => {
  process.env.STRIPE_SECRET_KEY = 'sk_live_abc';
  delete process.env.STRIPE_ALLOW_LIVE;
  assert.equal(stripe.enabled(), false);
  process.env.STRIPE_SECRET_KEY = 'sk_test_abc';
  assert.equal(stripe.enabled(), true);
  delete process.env.STRIPE_SECRET_KEY;
  assert.equal(stripe.enabled(), false);
});

test('without a Stripe key, paying by card says it is not switched on', async () => {
  delete process.env.STRIPE_SECRET_KEY;
  const c = await customer();
  const o = await newOrder(c);
  const res = await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  assert.equal(res.status, 501);
  assert.equal((await request(app).get('/api/restaurant')).body.restaurant.cardEnabled, false);
});

test('the webhook route rejects unsigned and wrongly signed messages', async () => {
  process.env.STRIPE_WEBHOOK_SECRET = WH_SECRET;
  const body = JSON.stringify({ type: 'ping', data: { object: {} } });
  assert.equal((await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').send(body)).status, 400);
  assert.equal((await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', sign(body, 'whsec_wrong')).send(body)).status, 400);
  assert.equal((await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', sign(body)).send(body)).status, 200);
});

test('card payment: Stripe page, confirmation, then a real refund when cancelled', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  fakeStripe(); calls = []; sessionPaid = true;
  const c = await customer();
  const o = await newOrder(c);

  const start = await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  assert.equal(start.status, 200);
  assert.match(start.body.redirectUrl, /^https:\/\/checkout\.stripe\.test\//);
  const sess = calls.find((x) => x.path === '/checkout/sessions');
  assert.equal(sess.body['line_items[0][price_data][unit_amount]'], '200'); // K50 at 25 per dollar
  assert.equal(sess.body['line_items[0][price_data][currency]'], 'usd');
  assert.equal(sess.body.client_reference_id, String(o.id));
  assert.equal(await orderStatus(o.id), 'pending_payment', 'not placed until Stripe confirms');
  assert.equal((await payRow(o.id)).status, 'pending');

  const done = await c.post(`/api/orders/${o.id}/card/confirm`).send({});
  assert.equal(done.status, 200);
  assert.equal(done.body.order.status, 'placed');
  assert.equal(done.body.order.payment.method, 'card');
  assert.equal((await payRow(o.id)).provider_payment_ref, 'pi_test_1');

  // Confirming again changes nothing and does not place the order twice.
  const again = await c.post(`/api/orders/${o.id}/card/confirm`).send({});
  assert.equal(again.body.order.status, 'placed');
  const hist = (await db.query("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND status = 'placed'", [o.id])).rows[0].n;
  assert.equal(hist, 1);

  // Cancelling before the kitchen accepts refunds 100% through Stripe.
  calls = [];
  const cancel = await c.post(`/api/orders/${o.id}/cancel`).send({});
  assert.equal(cancel.status, 200);
  const rf = calls.find((x) => x.path === '/refunds');
  assert.ok(rf, 'a refund was requested from Stripe');
  assert.equal(rf.body.payment_intent, 'pi_test_1');
  assert.equal(rf.body.amount, '200');
  assert.equal((await payRow(o.id)).status, 'refunded');
});

test('an unpaid Stripe session does not place the order', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  fakeStripe(); sessionPaid = false;
  const c = await customer();
  const o = await newOrder(c);
  await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  const res = await c.post(`/api/orders/${o.id}/card/confirm`).send({});
  assert.equal(res.body.order.status, 'pending_payment');
  assert.equal((await payRow(o.id)).status, 'pending');
  sessionPaid = true;
});

test('Stripe webhook places the order even if the customer never comes back', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  process.env.STRIPE_WEBHOOK_SECRET = WH_SECRET;
  fakeStripe(); sessionPaid = true;
  const c = await customer();
  const o = await newOrder(c);
  await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  const sessionId = (await payRow(o.id)).provider_ref;
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: sessionId } } });
  const res = await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', sign(body)).send(body);
  assert.equal(res.status, 200);
  assert.equal(await orderStatus(o.id), 'placed');
  assert.equal((await payRow(o.id)).status, 'paid');
});

test('paying after the time ran out is refunded automatically', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  fakeStripe(); sessionPaid = true; calls = [];
  const c = await customer();
  const o = await newOrder(c);
  await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  await db.query("UPDATE orders SET status = 'cancelled', cancel_reason = 'Payment time ran out' WHERE id = $1", [o.id]);
  await c.post(`/api/orders/${o.id}/card/confirm`).send({});
  assert.equal(await orderStatus(o.id), 'cancelled');
  const p = await payRow(o.id);
  assert.equal(p.status, 'refunded');
  assert.match(p.failure_reason, /Refunded in full/);
  assert.ok(calls.some((x) => x.path === '/refunds'));
});

test('a new card attempt replaces the old pending one', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  fakeStripe();
  const c = await customer();
  const o = await newOrder(c);
  await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' });
  const rows = (await db.query("SELECT status FROM payments WHERE order_id = $1 ORDER BY id", [o.id])).rows.map((r) => r.status);
  assert.deepEqual(rows, ['failed', 'pending']);
});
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
  [/^\/card-return\/(\d+)$/, cardReturnPage],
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

python3 - <<'PLATEFUL_EOF'
import re, sys
def patch(path, edits):
    s = open(path).read()
    changed = False
    for old, new, marker in edits:
        if marker in s:
            continue
        if old not in s:
            print(f'WARNING: could not patch {path}: missing "{old[:50]}..."'); sys.exit(1)
        s = s.replace(old, new, 1); changed = True
    open(path, 'w').write(s)
    print(('patched ' if changed else 'already patched ') + path)

patch('server/src/services/orders.js', [
  ("TRANSITIONS, createOrder,", "TRANSITIONS, markPlaced, createOrder,", "TRANSITIONS, markPlaced"),
  ("payments.refund({ method: pay.method, providerRef: pay.provider_ref, amount: fromCents(refundC) })",
   "payments.refund({ method: pay.method, providerRef: pay.provider_ref, paymentRef: pay.provider_payment_ref, amount: fromCents(refundC) })", "paymentRef: pay.provider_payment_ref"),
])
patch('server/src/services/payments.js', [
  ("async function refund({ amount }) {\n  return {",
   "async function refund({ method, paymentRef, amount }) {\n  if (method === 'card') return require('./stripe').refund({ paymentIntent: paymentRef, amount }); // a real refund through Stripe\n  return {", "require('./stripe').refund"),
])
patch('server/src/routes/orders.js', [
  ("const svc = require('../services/orders');", "const svc = require('../services/orders');\nconst cardPayments = require('../services/cardPayments');", "cardPayments = require"),
  ("  const d = parse(paySchema, req.body, res);\n  if (!d) return;\n",
   "  const d = parse(paySchema, req.body, res);\n  if (!d) return;\n  if (d.method === 'card') {\n    const { url } = await cardPayments.start(req.user, idOf(req)); // the customer pays on Stripe's page\n    return res.json({ redirectUrl: url });\n  }\n", "cardPayments.start"),
  ("router.post('/orders/:id/cancel',",
   "router.post('/orders/:id/card/confirm', requireRole('customer'), async (req, res) => {\n  res.json({ order: await cardPayments.confirm(req.user, idOf(req)) });\n});\n\nrouter.post('/orders/:id/cancel',", "/card/confirm"),
])
patch('server/src/app.js', [
  ("app.use(express.json({ limit: '100kb' }));",
   "app.use(express.json({\n    limit: '100kb',\n    // Stripe's signature is checked against the exact bytes it sent, so keep them for the webhook route.\n    verify: (req, res, buf) => { if (req.originalUrl.startsWith('/api/webhooks/')) req.rawBody = buf; },\n  }));", "req.rawBody"),
  ("const orderRoutes = require('./routes/orders');", "const orderRoutes = require('./routes/orders');\nconst webhookRoutes = require('./routes/webhooks');", "webhookRoutes = require"),
  ("  app.use('/api', orderRoutes);", "  app.use('/api', webhookRoutes);\n  app.use('/api', orderRoutes);", "app.use('/api', webhookRoutes)"),
])
patch('server/src/routes/public.js', [
  ("      isOpen: isOpenNow(r.opening_time, r.closing_time),", "      isOpen: isOpenNow(r.opening_time, r.closing_time),\n      cardEnabled: require('../services/stripe').enabled(),", "cardEnabled"),
])

patch('server/test/orders.test.js', [
  ("  assert.equal((await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' })).status, 501);",
   "  delete process.env.STRIPE_SECRET_KEY; // this test is about the case where card payments are not set up\n  assert.equal((await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' })).status, 501);",
   "delete process.env.STRIPE_SECRET_KEY"),
])
patch('server/src/config.js', [
  ("  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',",
   "  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',\n  // Card payments (Stripe test mode). Leave the key empty to keep card payments switched off.\n  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',", "stripeSecretKey"),
])


PLATEFUL_EOF

cd server
for f in src/services/stripe.js src/services/cardPayments.js src/routes/webhooks.js src/routes/orders.js src/app.js src/config.js; do node --check "$f"; done
npm run migrate
echo
echo "OK. Card payments are installed but stay switched off until a Stripe key is added to server/.env."
