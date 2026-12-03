process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { createApp } = require('../src/app');
const db = require('../src/db');
const svc = require('../src/services/orders');
const { lusakaToday, addDays } = require('../src/time');

const app = createApp();
const PW = 'Passw0rd!x';
const SEED_PW = process.env.SEED_PASSWORD || 'Plateful#2026';
let counter = 0;
const uniqueEmail = () => `test-${Date.now()}-${counter++}@plateful.test`;
const testItemIds = [];
const fx = {};
let original;

const MY_ORDERS = "SELECT id FROM orders WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'test-%@plateful.test')";

async function cleanup() {
  await db.query(`DELETE FROM refunds WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM payments WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM stock_log WHERE order_id IN (${MY_ORDERS})`);
  await db.query(`DELETE FROM orders WHERE id IN (${MY_ORDERS})`);
  if (testItemIds.length) {
    await db.query('DELETE FROM stock_log WHERE item_id = ANY($1)', [testItemIds]);
    await db.query('DELETE FROM menu_items WHERE id = ANY($1)', [testItemIds]);
  }
  await db.query("DELETE FROM audit_log WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'test-%@plateful.test')");
  await db.query("DELETE FROM users WHERE email LIKE 'test-%@plateful.test'");
}

async function customer() {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/register').send({ full_name: 'Test Customer', email: uniqueEmail(), password: PW });
  assert.equal(res.status, 201);
  return agent;
}
async function staff(email) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password: SEED_PW });
  assert.equal(res.status, 200, `could not log in as ${email}: run "npm run seed" first`);
  return agent;
}

const place = (agent, extra = {}) =>
  agent.post('/api/orders').send({ order_type: 'pickup', items: [{ item_id: fx.chicken, quantity: 2 }], ...extra });
const payMtn = (agent, id, msisdn = '0961234567', extra = {}) =>
  agent.post(`/api/orders/${id}/pay`).send({ method: 'mtn', msisdn, ...extra });
async function paidPickup(agent) {
  const o = (await place(agent)).body.order;
  const p = await payMtn(agent, o.id);
  assert.equal(p.status, 200);
  return p.body.order;
}
const step = (who, id, status, note) => who.post(`/api/orders/${id}/status`).send({ status, note });
async function stockLeft(item, date = lusakaToday()) {
  const r = await db.query('SELECT portions_left FROM item_daily_stock WHERE item_id = $1 AND stock_date = $2', [item, date]);
  return r.rows[0] ? r.rows[0].portions_left : null;
}
const slotIso = (days, hhmmLusaka) => {
  const [h, m] = hhmmLusaka.split(':').map(Number);
  const [y, mo, d] = addDays(lusakaToday(), days).split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h - 2, m, 0)).toISOString();
};

test.before(async () => {
  await cleanup();
  const r = (await db.query('SELECT * FROM restaurants ORDER BY id LIMIT 1')).rows[0];
  assert.ok(r, 'run "npm run seed" first');
  original = r;
  fx.rid = r.id;
  // Open all day so the tests do not depend on the time they are run.
  await db.query(
    "UPDATE restaurants SET opening_time = '00:00', closing_time = '23:59', slot_minutes = 30, max_orders_per_slot = 10, min_delivery_order = 60 WHERE id = $1",
    [r.id]
  );
  const cat = (await db.query('SELECT id FROM categories WHERE restaurant_id = $1 ORDER BY id LIMIT 1', [r.id])).rows[0];
  const mk = async (name, price, portions) => {
    const x = await db.query(
      'INSERT INTO menu_items (restaurant_id, category_id, name, price, daily_portions, low_stock_threshold) VALUES ($1,$2,$3,$4,$5,0) RETURNING id',
      [r.id, cat.id, name, price, portions]
    );
    testItemIds.push(x.rows[0].id);
    return x.rows[0].id;
  };
  fx.chicken = await mk('TEST Chicken', 50, 100);
  fx.drink = await mk('TEST Drink', 10, null);
  fx.scarce = await mk('TEST Scarce', 30, 2);
  fx.race = await mk('TEST Race', 30, 2);
  fx.sauce = (await db.query("INSERT INTO item_options (item_id, name, extra_price) VALUES ($1,'TEST Extra sauce',5) RETURNING id", [fx.chicken])).rows[0].id;
  fx.ownZone = (await db.query("SELECT id, fee FROM delivery_zones WHERE restaurant_id = $1 AND delivery_type = 'own_rider' AND is_active ORDER BY sort_order LIMIT 1", [r.id])).rows[0];
  fx.courierZone = (await db.query("SELECT id, fee FROM delivery_zones WHERE restaurant_id = $1 AND delivery_type = 'courier' AND is_active LIMIT 1", [r.id])).rows[0];
  fx.kitchen = await staff('kitchen@plateful.test');
  fx.rider = await staff('rider@plateful.test');
  fx.admin = await staff('admin@plateful.test');
});

test.after(async () => {
  if (original) {
    await db.query(
      'UPDATE restaurants SET opening_time = $2, closing_time = $3, slot_minutes = $4, max_orders_per_slot = $5, min_delivery_order = $6 WHERE id = $1',
      [original.id, original.opening_time, original.closing_time, original.slot_minutes, original.max_orders_per_slot, original.min_delivery_order]
    );
  }
  await cleanup();
  await db.pool.end();
});

// ---------- creating orders ----------
test('prices come from the database, never from the browser', async () => {
  const c = await customer();
  const res = await place(c, { items: [{ item_id: fx.chicken, quantity: 2, option_ids: [fx.sauce], price: 1, unit_price: 1, total: 1 }] });
  assert.equal(res.status, 201);
  assert.equal(res.body.order.subtotal, 110); // (50 + 5) x 2
  assert.equal(res.body.order.total, 110);
  assert.equal(res.body.order.status, 'pending_payment');
  assert.equal(res.body.order.items[0].unitPrice, 55);
  assert.ok(res.body.order.paymentDeadline);
  assert.match(res.body.order.orderNo, /^PF-\d{6}$/);
});

test('bad carts are rejected', async () => {
  const c = await customer();
  assert.equal((await place(c, { items: [] })).status, 400);
  assert.equal((await place(c, { items: [{ item_id: fx.chicken, quantity: 0 }] })).status, 400);
  assert.equal((await place(c, { items: [{ item_id: fx.chicken, quantity: 99 }] })).status, 400);
  assert.equal((await place(c, { items: [{ item_id: 99999999, quantity: 1 }] })).status, 400);
  assert.equal((await place(c, { items: [{ item_id: fx.chicken, quantity: 1, option_ids: [99999999] }] })).status, 400);
  assert.equal((await request(app).post('/api/orders').send({})).status, 401);
});

test('staff accounts cannot place customer orders', async () => {
  assert.equal((await place(fx.kitchen)).status, 403);
});

test('delivery needs an area and address, a minimum order, and adds the zone fee', async () => {
  const c = await customer();
  const noZone = await place(c, { order_type: 'delivery' });
  assert.equal(noZone.status, 400);

  const small = await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '12 Test Road, Kabulonga', items: [{ item_id: fx.drink, quantity: 1 }] });
  assert.equal(small.status, 400);
  assert.equal(small.body.code, 'below_minimum');

  const ok = await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '12 Test Road, Kabulonga' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.order.deliveryFee, fx.ownZone.fee);
  assert.equal(ok.body.order.total, 100 + fx.ownZone.fee);
  assert.equal(ok.body.order.zone.type, 'own_rider');
});

test('when the restaurant is closed, an order for now is refused', async () => {
  await db.query("UPDATE restaurants SET opening_time = '03:00', closing_time = '03:01' WHERE id = $1", [fx.rid]);
  try {
    const c = await customer();
    const res = await place(c);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'closed');
  } finally {
    await db.query("UPDATE restaurants SET opening_time = '00:00', closing_time = '23:59' WHERE id = $1", [fx.rid]);
  }
});

// ---------- stock ----------
test('stock is reserved when ordering and cannot be oversold', async () => {
  const c = await customer();
  const first = await place(c, { items: [{ item_id: fx.scarce, quantity: 2 }] });
  assert.equal(first.status, 201);
  assert.equal(await stockLeft(fx.scarce), 0);

  const second = await place(c, { items: [{ item_id: fx.scarce, quantity: 1 }] });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'out_of_stock');

  const menu = await request(app).get('/api/menu');
  const item = menu.body.categories.flatMap((x) => x.items).find((i) => i.id === fx.scarce);
  assert.equal(item.soldOut, true);

  // Cancelling before payment puts the portions back.
  const cancel = await c.post(`/api/orders/${first.body.order.id}/cancel`).send({});
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.order.status, 'cancelled');
  assert.equal(await stockLeft(fx.scarce), 2);
});

test('five customers racing for the last two portions: exactly two succeed', async () => {
  const agents = await Promise.all([1, 2, 3, 4, 5].map(() => customer()));
  const results = await Promise.all(agents.map((a) => place(a, { items: [{ item_id: fx.race, quantity: 1 }] })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 201, 409, 409, 409]);
  assert.equal(await stockLeft(fx.race), 0);
});

test('an unpaid order is cancelled when its payment time runs out, and the portions return', async () => {
  const c = await customer();
  const before = await stockLeft(fx.chicken);
  const o = (await place(c)).body.order;
  assert.equal(await stockLeft(fx.chicken), before - 2);

  await db.query("UPDATE orders SET created_at = now() - interval '11 minutes' WHERE id = $1", [o.id]);
  await svc.expireStalePayments();

  const after = await c.get(`/api/orders/${o.id}`);
  assert.equal(after.body.order.status, 'cancelled');
  assert.equal(after.body.order.cancelReason, 'Payment time ran out');
  assert.equal(await stockLeft(fx.chicken), before);
  assert.equal((await payMtn(c, o.id)).status, 409);
});

// ---------- paying ----------
test('payment: wrong network, failures, timeouts and retries', async () => {
  const c = await customer();
  const o = (await place(c)).body.order;

  assert.equal((await payMtn(c, o.id, '0971234567')).status, 400);          // Airtel number on MTN
  assert.equal((await payMtn(c, o.id, '12345')).status, 400);                // not a number
  delete process.env.STRIPE_SECRET_KEY; // this test is about the case where card payments are not set up
  assert.equal((await c.post(`/api/orders/${o.id}/pay`).send({ method: 'card' })).status, 501);

  const broke = await payMtn(c, o.id, '0961230000', { idempotency_key: 'key-insufficient' });
  assert.equal(broke.status, 402);
  assert.match(broke.body.error, /Insufficient funds/);
  assert.equal(broke.body.order.status, 'pending_payment');

  const pin = await payMtn(c, o.id, '0961231111', { idempotency_key: 'key-wrong-pin' });
  assert.equal(pin.status, 402);

  const slow = await payMtn(c, o.id, '0961239999', { idempotency_key: 'key-timeout' });
  assert.equal(slow.status, 402);
  assert.equal(slow.body.order.payment.status, 'timed_out');

  // The same failed request sent again returns the same answer and does not create a new payment.
  const rows = async () => (await db.query('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [o.id])).rows[0].n;
  const before = await rows();
  assert.equal((await payMtn(c, o.id, '0961230000', { idempotency_key: 'key-insufficient' })).status, 402);
  assert.equal(await rows(), before);

  // A fresh attempt with a working number succeeds.
  const good = await payMtn(c, o.id, '0961234567', { idempotency_key: 'key-good' });
  assert.equal(good.status, 200);
  assert.equal(good.body.order.status, 'placed');
  assert.equal(good.body.order.payment.status, 'paid');
  assert.equal(good.body.order.payment.phone, '096****567');
  assert.ok(good.body.order.estimatedReadyAt);
  assert.match(good.body.order.payment.reference, /^SIM-MTN-/);

  // No double charging: a repeat of the successful request, or a new attempt, changes nothing.
  const afterGood = await rows();
  assert.equal((await payMtn(c, o.id, '0961234567', { idempotency_key: 'key-good' })).status, 200);
  assert.equal((await payMtn(c, o.id, '0961234567', { idempotency_key: 'another-key' })).status, 409);
  assert.equal(await rows(), afterGood);
  const paid = await db.query("SELECT count(*)::int AS n FROM payments WHERE order_id = $1 AND status = 'paid'", [o.id]);
  assert.equal(paid.rows[0].n, 1);
});

test('airtel and zamtel numbers work on their own networks', async () => {
  const c = await customer();
  const a = (await place(c)).body.order;
  const air = await c.post(`/api/orders/${a.id}/pay`).send({ method: 'airtel', msisdn: '+260 97 123 4567' });
  assert.equal(air.status, 200);
  const b = (await place(c)).body.order;
  const zam = await c.post(`/api/orders/${b.id}/pay`).send({ method: 'zamtel', msisdn: '0951234567' });
  assert.equal(zam.status, 200);
});

test('cash is for pickup only, and is marked paid when the order is collected', async () => {
  const c = await customer();
  const delivery = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '5 Cash Road, Roma' })).body.order;
  assert.equal((await c.post(`/api/orders/${delivery.id}/pay`).send({ method: 'cash' })).status, 400);

  const pickup = (await place(c)).body.order;
  const cash = await c.post(`/api/orders/${pickup.id}/pay`).send({ method: 'cash' });
  assert.equal(cash.status, 200);
  assert.equal(cash.body.order.status, 'placed');
  assert.equal(cash.body.order.payment.status, 'pending');

  for (const s of ['accepted', 'preparing', 'ready', 'collected']) assert.equal((await step(fx.kitchen, pickup.id, s)).status, 200);
  const done = await c.get(`/api/orders/${pickup.id}`);
  assert.equal(done.body.order.status, 'collected');
  assert.equal(done.body.order.payment.status, 'paid');
});

// ---------- kitchen ----------
test('the kitchen only sees an order after it is paid', async () => {
  const c = await customer();
  const o = (await place(c)).body.order;
  const idsBefore = (await fx.kitchen.get('/api/kitchen/orders')).body.orders.map((x) => x.id);
  assert.equal(idsBefore.includes(o.id), false);

  await payMtn(c, o.id);
  const list = await fx.kitchen.get('/api/kitchen/orders');
  const mine = list.body.orders.find((x) => x.id === o.id);
  assert.ok(mine);
  assert.equal(mine.status, 'placed');
  assert.equal(mine.customer.name, 'Test Customer');
  assert.equal((await c.get('/api/kitchen/orders')).status, 403);
});

test('pickup order moves through the kitchen steps in order, and only the right people can do it', async () => {
  const c = await customer();
  const o = await paidPickup(c);

  assert.equal((await step(c, o.id, 'accepted')).status, 403);          // customers cannot
  assert.equal((await step(fx.rider, o.id, 'accepted')).status, 403);   // riders cannot do kitchen steps
  assert.equal((await step(fx.kitchen, o.id, 'ready')).status, 409);    // cannot skip steps
  assert.equal((await step(fx.kitchen, o.id, 'out_for_delivery')).status, 409);

  for (const s of ['accepted', 'preparing', 'ready']) {
    const r = await step(fx.kitchen, o.id, s);
    assert.equal(r.status, 200);
    assert.equal(r.body.order.status, s);
  }
  const collected = await step(fx.kitchen, o.id, 'collected');
  assert.equal(collected.status, 200);
  assert.deepEqual(collected.body.order.history.map((h) => h.status), ['pending_payment', 'placed', 'accepted', 'preparing', 'ready', 'collected']);
  assert.equal((await step(fx.kitchen, o.id, 'accepted')).status, 409);  // finished orders stay finished
});

// ---------- delivery ----------
test('delivery: the rider collects it, only that rider can finish it', async () => {
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '7 Rider Road, Woodlands' })).body.order;
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);

  assert.equal((await step(fx.kitchen, o.id, 'collected')).status, 409);   // not a pickup order
  const riderList = await fx.rider.get('/api/rider/orders');
  assert.ok(riderList.body.orders.some((x) => x.id === o.id));

  const out = await step(fx.rider, o.id, 'out_for_delivery');
  assert.equal(out.status, 200);
  assert.ok(out.body.order.riderId);

  const otherEmail = uniqueEmail();
  await db.query("INSERT INTO users (restaurant_id, full_name, email, password_hash, role) VALUES ($1,'Other Rider',$2,$3,'rider')", [fx.rid, otherEmail, bcrypt.hashSync(PW, 4)]);
  const other = request.agent(app);
  await other.post('/api/auth/login').send({ email: otherEmail, password: PW });
  assert.equal((await step(other, o.id, 'delivered')).status, 403);

  const done = await step(fx.rider, o.id, 'delivered');
  assert.equal(done.status, 200);
  assert.equal(done.body.order.status, 'awaiting_confirmation');   // the customer confirms it, not the rider
  const confirmed = await c.post(`/api/orders/${o.id}/confirm-delivery`).send({});
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.order.status, 'delivered');
});

test('a failed delivery is recorded and not refunded', async () => {
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '9 Nobody Home, Chilenje' })).body.order;
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  await step(fx.rider, o.id, 'out_for_delivery');
  const failed = await step(fx.rider, o.id, 'failed_delivery', 'Customer did not answer');
  assert.equal(failed.status, 200);
  assert.equal(failed.body.order.status, 'failed_delivery');
  assert.equal(failed.body.order.payment.status, 'paid');
  assert.equal(failed.body.order.refund, null);
});

test('courier zone orders are handled by the kitchen, not the riders', async () => {
  assert.ok(fx.courierZone, 'no courier zone found; run the migration and seed');
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.courierZone.id, delivery_address: 'Far Away Farm, Chongwe' })).body.order;
  assert.equal(o.deliveryFee, fx.courierZone.fee);
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  assert.equal((await step(fx.rider, o.id, 'out_for_delivery')).status, 403);
  assert.equal((await step(fx.kitchen, o.id, 'out_for_delivery', 'Booked on Yango')).status, 200);
  assert.equal((await step(fx.kitchen, o.id, 'delivered')).status, 200);
});

// ---------- cancelling and refunds ----------
test('cancelling a paid order refunds by stage: 100% before acceptance, 75% once accepted, 50% while cooking', async () => {
  const c = await customer();

  // Not yet accepted: everything back, portions return.
  const left0 = await stockLeft(fx.chicken);
  const a = await paidPickup(c);
  assert.equal(await stockLeft(fx.chicken), left0 - 2);
  const ra = await c.post(`/api/orders/${a.id}/cancel`).send({ reason: 'Changed my mind' });
  assert.equal(ra.status, 200);
  assert.equal(ra.body.order.status, 'cancelled');
  assert.equal(ra.body.order.refund.refundAmount, 100);
  assert.equal(ra.body.order.refund.heldAmount, 0);
  assert.equal(ra.body.order.payment.status, 'refunded');
  assert.equal(await stockLeft(fx.chicken), left0);

  // Accepted: 75% back, 25% held, portions return.
  const b = await paidPickup(c);
  await step(fx.kitchen, b.id, 'accepted');
  const rb = await c.post(`/api/orders/${b.id}/cancel`).send({});
  assert.equal(rb.body.order.refund.refundAmount, 75);
  assert.equal(rb.body.order.refund.heldAmount, 25);
  assert.equal(rb.body.order.payment.status, 'partially_refunded');
  assert.equal(await stockLeft(fx.chicken), left0);

  // Being prepared: 50% back, 50% held, food already made so portions do not return.
  const d = await paidPickup(c);
  await step(fx.kitchen, d.id, 'accepted');
  await step(fx.kitchen, d.id, 'preparing');
  const rd = await c.post(`/api/orders/${d.id}/cancel`).send({});
  assert.equal(rd.body.order.refund.refundAmount, 50);
  assert.equal(rd.body.order.refund.heldAmount, 50);
  assert.equal(await stockLeft(fx.chicken), left0 - 2);

  // Cancelling twice is not possible.
  assert.equal((await c.post(`/api/orders/${d.id}/cancel`).send({})).status, 409);
});

test('too late to cancel once the order is ready', async () => {
  const c = await customer();
  const o = await paidPickup(c);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  const res = await c.post(`/api/orders/${o.id}/cancel`).send({});
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'too_late');
});

test('when the restaurant cancels, the customer gets everything back', async () => {
  const c = await customer();
  const o = await paidPickup(c);
  await step(fx.kitchen, o.id, 'accepted');
  await step(fx.kitchen, o.id, 'preparing');

  assert.equal((await fx.kitchen.post(`/api/orders/${o.id}/reject`).send({})).status, 400);      // a reason is required
  assert.equal((await c.post(`/api/orders/${o.id}/reject`).send({ reason: 'I want a refund' })).status, 403);
  const res = await fx.kitchen.post(`/api/orders/${o.id}/reject`).send({ reason: 'We ran out of chicken' });
  assert.equal(res.status, 200);
  assert.equal(res.body.order.status, 'cancelled');
  assert.equal(res.body.order.refund.refundAmount, 100);
  assert.equal(res.body.order.refund.heldAmount, 0);
  assert.match(res.body.order.cancelReason, /ran out of chicken/);
});

// ---------- scheduled orders ----------
test('scheduled orders: valid slots only, slot limit, and the kitchen waits for the day', async () => {
  const c = await customer();
  const noon = slotIso(1, '12:00');

  assert.equal((await place(c, { scheduled_for: slotIso(1, '12:10') })).status, 400);        // not on the 30-minute grid
  assert.equal((await place(c, { scheduled_for: '2026-10-30T12:00:00' })).status, 400);      // no timezone
  assert.equal((await place(c, { scheduled_for: new Date(Date.now() + 5 * 60000).toISOString() })).status, 400); // too soon
  assert.equal((await place(c, { scheduled_for: slotIso(10, '12:00') })).status, 400);       // too far ahead

  const left0 = await stockLeft(fx.chicken, addDays(lusakaToday(), 1));
  const o = await place(c, { scheduled_for: noon });
  assert.equal(o.status, 201);
  assert.equal(new Date(o.body.order.scheduledFor).toISOString(), noon);
  // Stock for tomorrow is reserved, today's is untouched.
  assert.equal(await stockLeft(fx.chicken, addDays(lusakaToday(), 1)), (left0 === null ? 100 : left0) - 2);

  const paid = await c.post(`/api/orders/${o.body.order.id}/pay`).send({ method: 'cash' });
  assert.equal(paid.status, 200);
  assert.equal(new Date(paid.body.order.estimatedReadyAt).toISOString(), noon);

  const active = (await fx.kitchen.get('/api/kitchen/orders')).body.orders.map((x) => x.id);
  const scheduled = (await fx.kitchen.get('/api/kitchen/orders?view=scheduled')).body.orders.map((x) => x.id);
  assert.equal(active.includes(o.body.order.id), false);
  assert.equal(scheduled.includes(o.body.order.id), true);

  const early = await step(fx.kitchen, o.body.order.id, 'accepted');
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'too_early');
});

test('a full time slot refuses more orders', async () => {
  await db.query('UPDATE restaurants SET max_orders_per_slot = 1 WHERE id = $1', [fx.rid]);
  try {
    const c = await customer();
    const t = slotIso(2, '15:00');
    assert.equal((await place(c, { scheduled_for: t })).status, 201);
    const second = await place(c, { scheduled_for: t });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'slot_full');
    assert.equal((await place(c, { scheduled_for: slotIso(2, '15:30') })).status, 201);  // the next slot is free
  } finally {
    await db.query('UPDATE restaurants SET max_orders_per_slot = 10 WHERE id = $1', [fx.rid]);
  }
});

// ---------- privacy ----------
test('customers only see their own orders; staff can see any', async () => {
  const a = await customer();
  const b = await customer();
  const o = (await place(a)).body.order;

  assert.equal((await a.get(`/api/orders/${o.id}`)).status, 200);
  assert.equal((await b.get(`/api/orders/${o.id}`)).status, 404);
  assert.equal((await b.post(`/api/orders/${o.id}/cancel`).send({})).status, 404);
  assert.equal((await payMtn(b, o.id)).status, 404);
  assert.equal((await fx.kitchen.get(`/api/orders/${o.id}`)).status, 200);

  const mine = await a.get('/api/orders');
  assert.ok(mine.body.orders.some((x) => x.id === o.id));
  assert.equal((await b.get('/api/orders')).body.orders.some((x) => x.id === o.id), false);
  assert.equal((await request(app).get(`/api/orders/${o.id}`)).status, 401);
  assert.equal((await a.get('/api/orders/abc')).status, 400);
});

// AUTO-DELIVERY-CONFIRM-TESTS
// ---------- the customer confirms a delivery ----------
async function claimedDelivery() {
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '1 Confirm Close, Kabulonga' })).body.order;
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  await step(fx.rider, o.id, 'out_for_delivery');
  const r = await step(fx.rider, o.id, 'delivered');
  assert.equal(r.status, 200);
  assert.equal(r.body.order.status, 'awaiting_confirmation');
  return { c, o };
}

test('the rider only claims a delivery; the customer confirms it, and nobody else can', async () => {
  const { c, o } = await claimedDelivery();
  const stranger = await customer();
  assert.equal((await stranger.post(`/api/orders/${o.id}/confirm-delivery`).send({})).status, 404);
  assert.equal((await fx.kitchen.post(`/api/orders/${o.id}/confirm-delivery`).send({})).status, 403);
  const ok = await c.post(`/api/orders/${o.id}/confirm-delivery`).send({});
  assert.equal(ok.status, 200);
  assert.equal(ok.body.order.status, 'delivered');
  assert.equal(ok.body.order.deliveryConfirmedBy, 'customer');
  assert.equal((await c.post(`/api/orders/${o.id}/confirm-delivery`).send({})).status, 200);   // pressing twice is harmless
});

test('a customer can report "not received", and the admin can refund in full', async () => {
  const { c, o } = await claimedDelivery();
  const rep = await c.post(`/api/orders/${o.id}/report-problem`).send({ problem: 'not_received', note: 'Nobody came' });
  assert.equal(rep.status, 200);
  assert.equal(rep.body.order.status, 'disputed');
  assert.match(rep.body.order.disputeReason, /did not receive/);
  assert.equal((await c.post(`/api/orders/${o.id}/resolve`).send({ action: 'refund' })).status, 403);   // customers cannot settle it
  const list = await fx.admin.get('/api/admin/orders?filter=attention');
  assert.ok(list.body.orders.some((x) => x.id === o.id));
  const done = await fx.admin.post(`/api/orders/${o.id}/resolve`).send({ action: 'refund' });
  assert.equal(done.status, 200);
  assert.equal(done.body.order.status, 'cancelled');
  assert.equal(Number(done.body.order.refund.refundAmount), Number(o.total));
  assert.equal(done.body.order.payment.status, 'refunded');
});

test('the admin can mark a reported delivery as delivered', async () => {
  const { c, o } = await claimedDelivery();
  await c.post(`/api/orders/${o.id}/report-problem`).send({ problem: 'wrong_order' });
  const done = await fx.admin.post(`/api/orders/${o.id}/resolve`).send({ action: 'mark_delivered' });
  assert.equal(done.status, 200);
  assert.equal(done.body.order.status, 'delivered');
  assert.equal(done.body.order.deliveryConfirmedBy, 'admin');
});

test('a delivery nobody answers is confirmed automatically', async () => {
  const { c, o } = await claimedDelivery();
  await db.query("UPDATE orders SET delivered_claimed_at = now() - interval '20 minutes' WHERE id = $1", [o.id]);
  const seen = await c.get(`/api/orders/${o.id}`);
  assert.equal(seen.body.order.status, 'delivered');
  assert.equal(seen.body.order.deliveryConfirmedBy, 'auto');
});

test('a problem cannot be reported before the rider says it was delivered', async () => {
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '2 Early Street, Rhodes Park' })).body.order;
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  await step(fx.rider, o.id, 'out_for_delivery');
  assert.equal((await c.post(`/api/orders/${o.id}/report-problem`).send({ problem: 'not_received' })).status, 409);
  assert.equal((await c.post(`/api/orders/${o.id}/confirm-delivery`).send({})).status, 409);
});

// AUTO-TRACKING-TESTS
// ---------- following a delivery ----------
async function onTheWay() {
  const c = await customer();
  const o = (await place(c, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '3 Map Lane, Roma' })).body.order;
  await payMtn(c, o.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o.id, s);
  await step(fx.rider, o.id, 'out_for_delivery');
  return { c, o };
}
const sendLoc = (who, id, body) => who.post(`/api/orders/${id}/location`).send(body);

test('the rider shares a position while on the way, and the customer can follow it', async () => {
  const { c, o } = await onTheWay();
  const empty = await c.get(`/api/orders/${o.id}/tracking`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.live, true);
  assert.equal(empty.body.location, null);                 // nothing shared yet
  assert.ok(empty.body.rider.name);
  assert.equal((await sendLoc(fx.rider, o.id, { lat: -15.4, lng: 28.3, accuracy: 12 })).status, 200);
  assert.equal((await sendLoc(fx.rider, o.id, { lat: -15.41, lng: 28.31, accuracy: 9 })).status, 200);   // the newest position replaces the old one
  const t = await c.get(`/api/orders/${o.id}/tracking`);
  assert.equal(t.body.location.lat, -15.41);
  assert.equal(t.body.location.lng, 28.31);
  assert.ok(t.body.location.ageSeconds >= 0);
  const asAdmin = await fx.admin.get(`/api/orders/${o.id}/tracking`);
  assert.equal(asAdmin.status, 200);
});

test('only the assigned rider can send a position, only while on the way, and only real coordinates', async () => {
  const { c, o } = await onTheWay();
  const email = uniqueEmail();
  await db.query("INSERT INTO users (restaurant_id, full_name, email, password_hash, role) VALUES ($1,'Other Rider',$2,$3,'rider')", [fx.rid, email, bcrypt.hashSync(PW, 4)]);
  const other = request.agent(app);
  await other.post('/api/auth/login').send({ email, password: PW });
  assert.equal((await sendLoc(other, o.id, { lat: -15.4, lng: 28.3 })).status, 409);       // not their delivery
  assert.equal((await sendLoc(c, o.id, { lat: -15.4, lng: 28.3 })).status, 403);           // customers cannot send positions
  assert.equal((await sendLoc(fx.rider, o.id, { lat: 123, lng: 28.3 })).status, 400);      // not a real latitude
  assert.equal((await sendLoc(fx.rider, o.id, { lat: 'north', lng: 28.3 })).status, 400);
  // an order that is only ready (not out yet) has nothing to follow
  const c2 = await customer();
  const o2 = (await place(c2, { order_type: 'delivery', zone_id: fx.ownZone.id, delivery_address: '4 Early Lane, Roma' })).body.order;
  await payMtn(c2, o2.id);
  for (const s of ['accepted', 'preparing', 'ready']) await step(fx.kitchen, o2.id, s);
  assert.equal((await sendLoc(fx.rider, o2.id, { lat: -15.4, lng: 28.3 })).status, 409);
});

test('the position is deleted when the rider says delivered, and strangers cannot follow a delivery', async () => {
  const { c, o } = await onTheWay();
  await sendLoc(fx.rider, o.id, { lat: -15.4, lng: 28.3 });
  const stranger = await customer();
  assert.equal((await stranger.get(`/api/orders/${o.id}/tracking`)).status, 404);
  await step(fx.rider, o.id, 'delivered');
  const t = await c.get(`/api/orders/${o.id}/tracking`);
  assert.equal(t.body.live, false);
  assert.equal(t.body.location, null);
  assert.equal(t.body.rider, null);
  const left = await db.query('SELECT 1 FROM rider_locations WHERE order_id = $1', [o.id]);
  assert.equal(left.rowCount, 0);
});
