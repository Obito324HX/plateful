process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { createApp } = require('../src/app');
const db = require('../src/db');
const { lusakaToday, addDays } = require('../src/time');

const app = createApp();
const SEED_PW = process.env.SEED_PASSWORD || 'Plateful#2026';
const created = { items: [], zones: [], cats: [] };
let admin, kitchen, original;

async function login(email) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password: SEED_PW });
  assert.equal(res.status, 200, `could not log in as ${email}: run "npm run seed" first`);
  return agent;
}

test.before(async () => {
  original = (await db.query('SELECT * FROM restaurants ORDER BY id LIMIT 1')).rows[0];
  assert.ok(original, 'run "npm run seed" first');
  admin = await login('admin@plateful.test');
  kitchen = await login('kitchen@plateful.test');
});

test.after(async () => {
  if (created.items.length) {
    await db.query('DELETE FROM stock_log WHERE item_id = ANY($1)', [created.items]);
    await db.query('DELETE FROM menu_items WHERE id = ANY($1)', [created.items]);
  }
  if (created.zones.length) await db.query('DELETE FROM delivery_zones WHERE id = ANY($1)', [created.zones]);
  if (created.cats.length) await db.query('DELETE FROM categories WHERE id = ANY($1)', [created.cats]);
  await db.query(
    'UPDATE restaurants SET name = $2, opening_time = $3, closing_time = $4 WHERE id = $1',
    [original.id, original.name, original.opening_time, original.closing_time]
  );
  await db.pool.end();
});

test('only an admin can use the admin routes', async () => {
  assert.equal((await kitchen.get('/api/admin/menu')).status, 403);
  assert.equal((await request(app).get('/api/admin/dashboard')).status, 401);
  assert.equal((await kitchen.post('/api/admin/items').send({ name: 'Nope', price: 1, category_id: 1 })).status, 403);
});

test('admin can add an item, change its price and hide it', async () => {
  const menu = (await admin.get('/api/admin/menu')).body;
  const cat = menu.categories[0].id;
  const add = await admin.post('/api/admin/items').send({ name: 'TEST Admin Dish', price: 42.5, category_id: cat, daily_portions: 10 });
  assert.equal(add.status, 201);
  const id = add.body.id;
  created.items.push(id);

  assert.equal((await admin.patch(`/api/admin/items/${id}`).send({ price: 50 })).status, 200);
  assert.equal((await admin.patch(`/api/admin/items/${id}`).send({ is_available: false })).status, 200);

  const shown = (await admin.get('/api/admin/menu')).body.categories.flatMap((c) => c.items).find((i) => i.id === id);
  assert.equal(shown.price, 50);
  assert.equal(shown.isAvailable, false);
  assert.equal(shown.portionsLeft, 10);

  // A hidden item is not on the public menu.
  const pub = (await request(app).get('/api/menu')).body.categories.flatMap((c) => c.items).find((i) => i.id === id);
  assert.equal(pub.available, false);
});

test('bad item data is refused with a clear message', async () => {
  const cat = (await admin.get('/api/admin/menu')).body.categories[0].id;
  const neg = await admin.post('/api/admin/items').send({ name: 'TEST Bad', price: -5, category_id: cat });
  assert.equal(neg.status, 400);
  const img = await admin.post('/api/admin/items').send({ name: 'TEST Bad', price: 5, category_id: cat, image_url: 'javascript:alert(1)' });
  assert.equal(img.status, 400);
  assert.match(img.body.error, /https/);
  assert.equal((await admin.patch('/api/admin/items/999999').send({ price: 5 })).status, 404);
  assert.equal((await admin.patch(`/api/admin/items/${created.items[0]}`).send({})).status, 400);
});

test('setting stock keeps portions that are already sold', async () => {
  const id = created.items[0];
  const today = lusakaToday();
  // Pretend 4 of the 10 portions were sold today.
  await db.query(
    `INSERT INTO item_daily_stock (item_id, stock_date, portions_total, portions_left) VALUES ($1,$2,10,6)
     ON CONFLICT (item_id, stock_date) DO UPDATE SET portions_total = 10, portions_left = 6`, [id, today]);
  const up = await admin.put(`/api/admin/items/${id}/stock`).send({ date: today, portions: 25 });
  assert.equal(up.status, 200);
  assert.equal(up.body.portionsTotal, 25);
  assert.equal(up.body.portionsLeft, 21); // 25 - 4 sold
  const down = await admin.put(`/api/admin/items/${id}/stock`).send({ date: today, portions: 3 });
  assert.equal(down.body.portionsLeft, 0); // never below zero
  const row = (await db.query('SELECT portions_total, portions_left FROM item_daily_stock WHERE item_id = $1 AND stock_date = $2', [id, today])).rows[0];
  assert.deepEqual(row, { portions_total: 3, portions_left: 0 });
});

test('stock dates are limited to the next 7 days and tracked items only', async () => {
  const id = created.items[0];
  assert.equal((await admin.put(`/api/admin/items/${id}/stock`).send({ date: addDays(lusakaToday(), 30), portions: 5 })).status, 400);
  assert.equal((await admin.put(`/api/admin/items/${id}/stock`).send({ date: addDays(lusakaToday(), -1), portions: 5 })).status, 400);
  await admin.patch(`/api/admin/items/${id}`).send({ daily_portions: null });
  assert.equal((await admin.put(`/api/admin/items/${id}/stock`).send({ date: lusakaToday(), portions: 5 })).status, 409);
});

test('extras can be added and turned off', async () => {
  const id = created.items[0];
  const add = await admin.post(`/api/admin/items/${id}/options`).send({ name: 'TEST Extra', extra_price: 7 });
  assert.equal(add.status, 201);
  assert.equal((await admin.patch(`/api/admin/options/${add.body.id}`).send({ is_active: false })).status, 200);
  const opt = (await admin.get('/api/admin/menu')).body.categories.flatMap((c) => c.items).find((i) => i.id === id).options[0];
  assert.equal(opt.isActive, false);
  assert.equal(opt.extraPrice, 7);
});

test('delivery areas can be added and switched off', async () => {
  const add = await admin.post('/api/admin/zones').send({ name: 'TEST Zone', delivery_type: 'courier', fee: 99 });
  assert.equal(add.status, 201);
  created.zones.push(add.body.id);
  assert.equal((await request(app).get('/api/zones')).body.zones.some((z) => z.id === add.body.id), true);
  await admin.patch(`/api/admin/zones/${add.body.id}`).send({ is_active: false });
  assert.equal((await request(app).get('/api/zones')).body.zones.some((z) => z.id === add.body.id), false);
  assert.equal((await admin.post('/api/admin/zones').send({ name: 'TEST', delivery_type: 'boat', fee: 1 })).status, 400);
});

test('settings: rebrand works, wrong opening hours are refused', async () => {
  const ok = await admin.patch('/api/admin/settings').send({ name: 'TEST Rebrand Kitchen' });
  assert.equal(ok.status, 200);
  assert.equal((await request(app).get('/api/restaurant')).body.restaurant.name, 'TEST Rebrand Kitchen');
  const bad = await admin.patch('/api/admin/settings').send({ opening_time: '22:00', closing_time: '09:00' });
  assert.equal(bad.status, 400);
  assert.equal((await admin.patch('/api/admin/settings').send({ slot_minutes: 2 })).status, 400);
});

test('refund percentages can be changed, but only between 0 and 100', async () => {
  const before = (await admin.get('/api/admin/settings')).body.refundRules.find((r) => r.stage === 'accepted').refundPercent;
  assert.equal((await admin.patch('/api/admin/refund-rules/accepted').send({ refund_percent: 60 })).status, 200);
  assert.equal((await request(app).get('/api/restaurant')).body.refundRules.find((r) => r.stage === 'accepted').refundPercent, 60);
  assert.equal((await admin.patch('/api/admin/refund-rules/accepted').send({ refund_percent: 140 })).status, 400);
  assert.equal((await admin.patch('/api/admin/refund-rules/nothing').send({ refund_percent: 10 })).status, 404);
  await admin.patch('/api/admin/refund-rules/accepted').send({ refund_percent: before });
});

test('dashboard returns a complete, gap-free report', async () => {
  const res = await admin.get('/api/admin/dashboard?days=7');
  assert.equal(res.status, 200);
  assert.equal(res.body.series.length, 7);
  assert.equal(res.body.series[6].date, lusakaToday());
  for (const k of ['orders', 'revenue', 'averageOrder', 'refunded', 'cancelled']) assert.equal(typeof res.body.summary[k], 'number');
  assert.ok(Array.isArray(res.body.topItems) && Array.isArray(res.body.busyHours) && Array.isArray(res.body.stockSuggestions));
  // An unknown range falls back to 7 days instead of failing.
  assert.equal((await admin.get('/api/admin/dashboard?days=abc')).body.days, 7);
});
