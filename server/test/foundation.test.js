process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { createApp } = require('../src/app');
const db = require('../src/db');
const { lusakaToday, addDays, isOpenNow } = require('../src/time');

const app = createApp();
const PW = 'Passw0rd!x';
let counter = 0;
const uniqueEmail = () => `test-${Date.now()}-${counter++}@plateful.test`;
const testItemIds = [];

async function cleanup() {
  await db.query("DELETE FROM audit_log WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'test-%@plateful.test')");
  await db.query("DELETE FROM users WHERE email LIKE 'test-%@plateful.test'");
  if (testItemIds.length) await db.query('DELETE FROM menu_items WHERE id = ANY($1)', [testItemIds]);
}

test.before(cleanup);
test.after(async () => {
  await cleanup();
  await db.pool.end();
});

// ---------- health ----------
test('health check reports the database is up', async () => {
  const res = await request(app).get('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.database, 'up');
});

// ---------- registration and login ----------
test('a customer can register, and the password is never returned', async () => {
  const res = await request(app).post('/api/auth/register')
    .send({ full_name: 'Test Customer', email: uniqueEmail(), password: PW });
  assert.equal(res.status, 201);
  assert.equal(res.body.user.role, 'customer');
  assert.equal(JSON.stringify(res.body).includes('password'), false);
  assert.ok(res.headers['set-cookie'][0].includes('HttpOnly'));
});

test('registering cannot create an admin, even if the request asks for it', async () => {
  const email = uniqueEmail();
  const res = await request(app).post('/api/auth/register')
    .send({ full_name: 'Sneaky User', email, password: PW, role: 'admin' });
  assert.equal(res.status, 201);
  assert.equal(res.body.user.role, 'customer');
});

test('the same email cannot be registered twice, even in different capitals', async () => {
  const email = uniqueEmail();
  await request(app).post('/api/auth/register').send({ full_name: 'First', email, password: PW });
  const res = await request(app).post('/api/auth/register')
    .send({ full_name: 'Second', email: email.toUpperCase(), password: PW });
  assert.equal(res.status, 409);
});

test('weak passwords and bad emails are rejected', async () => {
  const weak = await request(app).post('/api/auth/register')
    .send({ full_name: 'Weak Pass', email: uniqueEmail(), password: 'short' });
  assert.equal(weak.status, 400);
  const noNumber = await request(app).post('/api/auth/register')
    .send({ full_name: 'No Number', email: uniqueEmail(), password: 'onlyletters' });
  assert.equal(noNumber.status, 400);
  const badEmail = await request(app).post('/api/auth/register')
    .send({ full_name: 'Bad Email', email: 'not-an-email', password: PW });
  assert.equal(badEmail.status, 400);
});

test('login works, and a wrong password gives the same message as an unknown email', async () => {
  const email = uniqueEmail();
  await request(app).post('/api/auth/register').send({ full_name: 'Login Test', email, password: PW });

  const good = await request(app).post('/api/auth/login').send({ email, password: PW });
  assert.equal(good.status, 200);

  const wrongPw = await request(app).post('/api/auth/login').send({ email, password: 'Wrong1234' });
  const noUser = await request(app).post('/api/auth/login').send({ email: uniqueEmail(), password: 'Wrong1234' });
  assert.equal(wrongPw.status, 401);
  assert.equal(noUser.status, 401);
  assert.equal(wrongPw.body.error, noUser.body.error);
});

test('a logged-in customer can see their own account; a visitor cannot', async () => {
  const agent = request.agent(app);
  const email = uniqueEmail();
  await agent.post('/api/auth/register').send({ full_name: 'Me Test', email, password: PW });
  const me = await agent.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, email);

  await agent.post('/api/auth/logout');
  const after = await agent.get('/api/auth/me');
  assert.equal(after.status, 401);

  const visitor = await request(app).get('/api/auth/me');
  assert.equal(visitor.status, 401);
});

// ---------- roles ----------
test('customers and visitors cannot use admin routes', async () => {
  const visitor = await request(app).get('/api/admin/staff');
  assert.equal(visitor.status, 401);

  const agent = request.agent(app);
  await agent.post('/api/auth/register').send({ full_name: 'Not Admin', email: uniqueEmail(), password: PW });
  const res = await agent.get('/api/admin/staff');
  assert.equal(res.status, 403);
});

test('an admin can create kitchen staff, who then cannot use admin routes; deactivated staff cannot log in', async () => {
  const adminEmail = uniqueEmail();
  await db.query(
    "INSERT INTO users (full_name, email, password_hash, role) VALUES ('Test Admin', $1, $2, 'admin')",
    [adminEmail, bcrypt.hashSync(PW, 4)]
  );
  const admin = request.agent(app);
  assert.equal((await admin.post('/api/auth/login').send({ email: adminEmail, password: PW })).status, 200);

  const kitchenEmail = uniqueEmail();
  const created = await admin.post('/api/admin/staff')
    .send({ full_name: 'Test Kitchen', email: kitchenEmail, password: PW, role: 'kitchen' });
  assert.equal(created.status, 201);
  assert.equal(created.body.staff.role, 'kitchen');

  const list = await admin.get('/api/admin/staff');
  assert.equal(list.status, 200);
  assert.ok(list.body.staff.some((s) => s.email === kitchenEmail));

  const badRole = await admin.post('/api/admin/staff')
    .send({ full_name: 'Bad Role', email: uniqueEmail(), password: PW, role: 'customer' });
  assert.equal(badRole.status, 400);

  const kitchen = request.agent(app);
  assert.equal((await kitchen.post('/api/auth/login').send({ email: kitchenEmail, password: PW })).status, 200);
  assert.equal((await kitchen.get('/api/admin/staff')).status, 403);

  // Deactivate: the kitchen user's existing session stops working at once, and login is refused.
  const off = await admin.patch(`/api/admin/staff/${created.body.staff.id}/active`).send({ is_active: false });
  assert.equal(off.status, 200);
  assert.equal((await kitchen.get('/api/auth/me')).status, 401);
  assert.equal((await request(app).post('/api/auth/login').send({ email: kitchenEmail, password: PW })).status, 401);

  const audit = await db.query("SELECT action FROM audit_log WHERE entity = 'user' AND entity_id = $1 ORDER BY id", [String(created.body.staff.id)]);
  assert.deepEqual(audit.rows.map((r) => r.action), ['staff.create', 'staff.deactivate']);
});

test('an admin cannot deactivate their own account', async () => {
  const email = uniqueEmail();
  const ins = await db.query(
    "INSERT INTO users (full_name, email, password_hash, role) VALUES ('Self Admin', $1, $2, 'admin') RETURNING id",
    [email, bcrypt.hashSync(PW, 4)]
  );
  const admin = request.agent(app);
  await admin.post('/api/auth/login').send({ email, password: PW });
  const res = await admin.patch(`/api/admin/staff/${ins.rows[0].id}/active`).send({ is_active: false });
  assert.equal(res.status, 400);
});

test('bad JSON is rejected cleanly', async () => {
  const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{oops');
  assert.equal(res.status, 400);
});

// ---------- public data (needs the seed data: run "npm run seed" first) ----------
test('restaurant details include the refund rules', async () => {
  const res = await request(app).get('/api/restaurant');
  assert.equal(res.status, 200, 'run "npm run seed" first');
  assert.equal(typeof res.body.restaurant.isOpen, 'boolean');
  assert.equal(res.body.refundRules.length, 7);
  const rule = (s) => res.body.refundRules.find((r) => r.stage === s).refundPercent;
  assert.equal(rule('placed'), 100);
  assert.equal(rule('accepted'), 75);
  assert.equal(rule('preparing'), 50);
  assert.equal(rule('out_for_delivery'), 0);
});

test('delivery zones are listed with fees', async () => {
  const res = await request(app).get('/api/zones');
  assert.equal(res.status, 200);
  assert.ok(res.body.zones.length >= 4);
  assert.ok(res.body.zones.some((z) => z.deliveryType === 'courier'));
  assert.equal(typeof res.body.zones[0].fee, 'number');
});

test('the menu lists categories with numeric prices', async () => {
  const res = await request(app).get('/api/menu');
  assert.equal(res.status, 200);
  assert.ok(res.body.categories.length >= 5);
  const items = res.body.categories.flatMap((c) => c.items);
  assert.ok(items.length >= 15);
  assert.ok(items.every((i) => typeof i.price === 'number'));
});

test('menu dates are validated', async () => {
  assert.equal((await request(app).get('/api/menu?date=nonsense')).status, 400);
  assert.equal((await request(app).get('/api/menu?date=2020-01-01')).status, 400);
  assert.equal((await request(app).get('/api/menu?date=' + addDays(lusakaToday(), 30))).status, 400);
  assert.equal((await request(app).get('/api/menu?date=' + addDays(lusakaToday(), 1))).status, 200);
});

test('stock is counted per date: sold out today does not mean sold out tomorrow', async () => {
  const cat = (await db.query('SELECT id, restaurant_id FROM categories ORDER BY id LIMIT 1')).rows[0];
  const item = (await db.query(
    "INSERT INTO menu_items (restaurant_id, category_id, name, price, daily_portions, low_stock_threshold) VALUES ($1,$2,'TEST stock item',10,4,2) RETURNING id",
    [cat.restaurant_id, cat.id]
  )).rows[0];
  testItemIds.push(item.id);
  const today = lusakaToday();
  const find = (res) => res.body.categories.flatMap((c) => c.items).find((i) => i.id === item.id);

  // Nothing ordered yet: full default portions are available.
  let res = await request(app).get('/api/menu');
  assert.equal(find(res).available, true);
  assert.equal(find(res).lowStock, false);

  // Down to 2 portions: low stock warning.
  await db.query('INSERT INTO item_daily_stock (item_id, stock_date, portions_total, portions_left) VALUES ($1,$2,4,2)', [item.id, today]);
  res = await request(app).get('/api/menu');
  assert.equal(find(res).available, true);
  assert.equal(find(res).lowStock, true);
  assert.equal(find(res).portionsLeft, 2);

  // Sold out today.
  await db.query('UPDATE item_daily_stock SET portions_left = 0 WHERE item_id = $1 AND stock_date = $2', [item.id, today]);
  res = await request(app).get('/api/menu');
  assert.equal(find(res).available, false);
  assert.equal(find(res).soldOut, true);

  // Tomorrow has its own fresh stock.
  res = await request(app).get('/api/menu?date=' + addDays(today, 1));
  assert.equal(find(res).available, true);

  // Switched off by hand: unavailable but not "sold out".
  await db.query('UPDATE menu_items SET is_available = FALSE WHERE id = $1', [item.id]);
  res = await request(app).get('/api/menu?date=' + addDays(today, 1));
  assert.equal(find(res).available, false);
  assert.equal(find(res).soldOut, false);
});

test('the database refuses to let stock go below zero', async () => {
  const item = (await db.query(
    "INSERT INTO menu_items (restaurant_id, category_id, name, price, daily_portions) SELECT restaurant_id, id, 'TEST floor item', 10, 1 FROM categories ORDER BY id LIMIT 1 RETURNING id"
  )).rows[0];
  testItemIds.push(item.id);
  await db.query('INSERT INTO item_daily_stock (item_id, stock_date, portions_total, portions_left) VALUES ($1, $2, 1, 0)', [item.id, lusakaToday()]);
  await assert.rejects(
    db.query('UPDATE item_daily_stock SET portions_left = portions_left - 1 WHERE item_id = $1', [item.id]),
    /item_daily_stock_portions_left_check/
  );
});

// ---------- opening hours ----------
test('opening hours use Lusaka time', () => {
  assert.equal(isOpenNow('08:00:00', '21:00:00', new Date('2026-10-22T05:59:00Z')), false); // 07:59
  assert.equal(isOpenNow('08:00:00', '21:00:00', new Date('2026-10-22T06:00:00Z')), true);  // 08:00
  assert.equal(isOpenNow('08:00:00', '21:00:00', new Date('2026-10-22T18:59:00Z')), true);  // 20:59
  assert.equal(isOpenNow('08:00:00', '21:00:00', new Date('2026-10-22T19:00:00Z')), false); // 21:00
});
