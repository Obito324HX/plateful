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
