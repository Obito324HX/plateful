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
