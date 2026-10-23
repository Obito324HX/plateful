#!/usr/bin/env bash
# Plateful batch 5: admin screens (dashboard, menu and stock, delivery areas, settings, staff). Run from ~/plateful.
set -e
[ -d server ] && [ -d client ] || { echo "Run this from inside ~/plateful (the folder that has server/ and client/ in it)."; exit 1; }
cat > server/src/routes/adminCatalog.js <<'PLATEFUL_EOF'
// Admin: menu, stock, delivery zones, restaurant settings and refund percentages.
// Mounted inside the admin router, so every route here is admin-only.
const express = require('express');
const { z } = require('zod');
const { query, tx } = require('../db');
const { parse, audit, getRestaurant } = require('../util');
const { HttpError } = require('../errors');
const { lusakaToday, isValidDate, daysBetween } = require('../time');

const router = express.Router();

const idParam = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid id.', 'bad_id');
  return id;
};
const money = z.number({ message: 'Enter a number' }).min(0, 'Cannot be negative').max(100000, 'Too large');
const optText = (max) => z.string().trim().max(max, 'Too long');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must look like 08:00');

// Builds "UPDATE ... SET a = $2, b = $3" from the fields that were actually sent.
function setClause(map, data, startAt = 2) {
  const cols = [], vals = [];
  for (const [field, col] of Object.entries(map)) {
    if (data[field] !== undefined) { vals.push(data[field] === '' ? null : data[field]); cols.push(`${col} = $${startAt + vals.length - 1}`); }
  }
  if (!cols.length) throw new HttpError(400, 'Nothing to change.', 'empty');
  return { sql: cols.join(', '), vals };
}

// ---------------------------------------------------------------- menu
router.get('/menu', async (req, res) => {
  const date = req.query.date ? String(req.query.date) : lusakaToday();
  if (!isValidDate(date)) throw new HttpError(400, 'Date must look like 2026-10-23.', 'bad_date');
  const r = await getRestaurant();
  const cats = await query('SELECT id, name, sort_order, is_active FROM categories WHERE restaurant_id = $1 ORDER BY sort_order, id', [r.id]);
  const items = await query(
    `SELECT m.*, s.portions_total, s.portions_left
     FROM menu_items m LEFT JOIN item_daily_stock s ON s.item_id = m.id AND s.stock_date = $2
     WHERE m.restaurant_id = $1 ORDER BY m.sort_order, m.id`, [r.id, date]);
  const opts = await query('SELECT id, item_id, name, extra_price, is_active FROM item_options ORDER BY id');
  res.json({
    date,
    categories: cats.rows.map((c) => ({
      id: c.id, name: c.name, isActive: c.is_active,
      items: items.rows.filter((m) => m.category_id === c.id).map((m) => ({
        id: m.id, name: m.name, description: m.description, price: m.price, imageUrl: m.image_url,
        isAvailable: m.is_available, dailyPortions: m.daily_portions, lowStockThreshold: m.low_stock_threshold, prepMinutes: m.prep_minutes,
        portionsTotal: m.daily_portions === null ? null : (m.portions_total ?? m.daily_portions),
        portionsLeft: m.daily_portions === null ? null : (m.portions_left ?? m.daily_portions),
        options: opts.rows.filter((o) => o.item_id === m.id).map((o) => ({ id: o.id, name: o.name, extraPrice: o.extra_price, isActive: o.is_active })),
      })),
    })),
  });
});

router.post('/categories', async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(2, 'Name is too short').max(60) }), req.body, res);
  if (!d) return;
  const r = await getRestaurant();
  const { rows } = await query(
    `INSERT INTO categories (restaurant_id, name, sort_order)
     VALUES ($1, $2, COALESCE((SELECT MAX(sort_order) + 1 FROM categories WHERE restaurant_id = $1), 0)) RETURNING id, name, is_active`,
    [r.id, d.name]);
  await audit(req, 'category.create', 'category', rows[0].id, { name: d.name });
  res.status(201).json({ category: { id: rows[0].id, name: rows[0].name, isActive: rows[0].is_active } });
});

router.patch('/categories/:id', async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(2).max(60).optional(), is_active: z.boolean().optional() }), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const { sql, vals } = setClause({ name: 'name', is_active: 'is_active' }, d);
  const { rowCount } = await query(`UPDATE categories SET ${sql} WHERE id = $1`, [id, ...vals]);
  if (!rowCount) throw new HttpError(404, 'Category not found.', 'not_found');
  await audit(req, 'category.update', 'category', id, d);
  res.json({ ok: true });
});

const itemFields = {
  name: z.string().trim().min(2, 'Name is too short').max(80),
  description: optText(300),
  price: money,
  image_url: z.string().trim().max(500).refine((v) => v === '' || /^https:\/\//.test(v), 'Picture link must start with https://'),
  is_available: z.boolean(),
  daily_portions: z.number().int('Whole portions only').min(0).max(1000).nullable(),
  low_stock_threshold: z.number().int().min(0).max(100),
  prep_minutes: z.number().int('Whole minutes only').min(1).max(240),
  category_id: z.number().int().positive(),
};
const ITEM_COLS = {
  name: 'name', description: 'description', price: 'price', image_url: 'image_url', is_available: 'is_available',
  daily_portions: 'daily_portions', low_stock_threshold: 'low_stock_threshold', prep_minutes: 'prep_minutes', category_id: 'category_id',
};

router.post('/items', async (req, res) => {
  const d = parse(z.object({ ...itemFields, daily_portions: itemFields.daily_portions.optional(), description: itemFields.description.optional(),
    image_url: itemFields.image_url.optional(), is_available: itemFields.is_available.optional(),
    low_stock_threshold: itemFields.low_stock_threshold.optional(), prep_minutes: itemFields.prep_minutes.optional() }), req.body, res);
  if (!d) return;
  const r = await getRestaurant();
  const cat = await query('SELECT 1 FROM categories WHERE id = $1 AND restaurant_id = $2', [d.category_id, r.id]);
  if (!cat.rowCount) throw new HttpError(400, 'Choose a valid category.', 'bad_category');
  const { rows } = await query(
    `INSERT INTO menu_items (restaurant_id, category_id, name, description, price, image_url, is_available, daily_portions, low_stock_threshold, prep_minutes, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, COALESCE((SELECT MAX(sort_order) + 1 FROM menu_items WHERE restaurant_id = $1), 0)) RETURNING id`,
    [r.id, d.category_id, d.name, d.description || null, d.price, d.image_url || null, d.is_available ?? true,
      d.daily_portions ?? null, d.low_stock_threshold ?? 5, d.prep_minutes ?? 15]);
  await audit(req, 'item.create', 'menu_item', rows[0].id, { name: d.name, price: d.price });
  res.status(201).json({ id: rows[0].id });
});

router.patch('/items/:id', async (req, res) => {
  const partial = Object.fromEntries(Object.entries(itemFields).map(([k, v]) => [k, v.optional()]));
  const d = parse(z.object(partial), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const { sql, vals } = setClause(ITEM_COLS, d);
  const { rowCount } = await query(`UPDATE menu_items SET ${sql} WHERE id = $1`, [id, ...vals]);
  if (!rowCount) throw new HttpError(404, 'Item not found.', 'not_found');
  await audit(req, 'item.update', 'menu_item', id, d); // prices of past orders never change: orders keep their own copy
  res.json({ ok: true });
});

router.post('/items/:id/options', async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(2).max(60), extra_price: money.default(0) }), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const found = await query('SELECT 1 FROM menu_items WHERE id = $1', [id]);
  if (!found.rowCount) throw new HttpError(404, 'Item not found.', 'not_found');
  const { rows } = await query('INSERT INTO item_options (item_id, name, extra_price) VALUES ($1,$2,$3) RETURNING id', [id, d.name, d.extra_price]);
  await audit(req, 'option.create', 'item_option', rows[0].id, d);
  res.status(201).json({ id: rows[0].id });
});

router.patch('/options/:id', async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(2).max(60).optional(), extra_price: money.optional(), is_active: z.boolean().optional() }), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const { sql, vals } = setClause({ name: 'name', extra_price: 'extra_price', is_active: 'is_active' }, d);
  const { rowCount } = await query(`UPDATE item_options SET ${sql} WHERE id = $1`, [id, ...vals]);
  if (!rowCount) throw new HttpError(404, 'Option not found.', 'not_found');
  await audit(req, 'option.update', 'item_option', id, d);
  res.json({ ok: true });
});

// Set how many portions of an item are available on one date.
// Portions already sold that day stay sold: sold = old total - old left.
router.put('/items/:id/stock', async (req, res) => {
  const d = parse(z.object({
    date: z.string().refine(isValidDate, 'Date must look like 2026-10-23'),
    portions: z.number({ message: 'Enter a number' }).int('Whole portions only').min(0).max(1000),
  }), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const ahead = daysBetween(lusakaToday(), d.date);
  if (ahead < 0 || ahead > 7) throw new HttpError(400, 'You can set stock for today and the next 7 days.', 'bad_date');
  const item = (await query('SELECT id, daily_portions FROM menu_items WHERE id = $1', [id])).rows[0];
  if (!item) throw new HttpError(404, 'Item not found.', 'not_found');
  if (item.daily_portions === null) throw new HttpError(409, 'Stock is not tracked for this item. Set daily portions first.', 'not_tracked');

  const out = await tx(async (c) => {
    await c.query(
      `INSERT INTO item_daily_stock (item_id, stock_date, portions_total, portions_left)
       VALUES ($1,$2,$3,$3) ON CONFLICT (item_id, stock_date) DO NOTHING`, [id, d.date, item.daily_portions]);
    const cur = (await c.query('SELECT portions_total, portions_left FROM item_daily_stock WHERE item_id = $1 AND stock_date = $2 FOR UPDATE', [id, d.date])).rows[0];
    const sold = cur.portions_total - cur.portions_left;
    const left = Math.max(0, d.portions - sold);
    await c.query('UPDATE item_daily_stock SET portions_total = $3, portions_left = $4 WHERE item_id = $1 AND stock_date = $2', [id, d.date, d.portions, left]);
    await c.query("INSERT INTO stock_log (item_id, stock_date, change, reason) VALUES ($1,$2,$3,'admin')", [id, d.date, left - cur.portions_left]);
    return { portionsTotal: d.portions, portionsLeft: left, sold };
  });
  await audit(req, 'stock.set', 'menu_item', id, { date: d.date, portions: d.portions });
  res.json(out);
});

// ---------------------------------------------------------------- delivery zones
router.get('/zones', async (req, res) => {
  const r = await getRestaurant();
  const { rows } = await query('SELECT id, name, description, delivery_type, fee, is_active FROM delivery_zones WHERE restaurant_id = $1 ORDER BY sort_order, id', [r.id]);
  res.json({ zones: rows.map((z) => ({ id: z.id, name: z.name, description: z.description, deliveryType: z.delivery_type, fee: z.fee, isActive: z.is_active })) });
});

const zoneFields = {
  name: z.string().trim().min(2).max(80),
  description: optText(200),
  delivery_type: z.enum(['own_rider', 'courier'], { message: 'Type must be own_rider or courier' }),
  fee: money,
  is_active: z.boolean(),
};
router.post('/zones', async (req, res) => {
  const d = parse(z.object({ ...zoneFields, description: zoneFields.description.optional(), is_active: zoneFields.is_active.optional() }), req.body, res);
  if (!d) return;
  const r = await getRestaurant();
  const { rows } = await query(
    `INSERT INTO delivery_zones (restaurant_id, name, description, delivery_type, fee, is_active, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6, COALESCE((SELECT MAX(sort_order) + 1 FROM delivery_zones WHERE restaurant_id = $1), 0)) RETURNING id`,
    [r.id, d.name, d.description || null, d.delivery_type, d.fee, d.is_active ?? true]);
  await audit(req, 'zone.create', 'delivery_zone', rows[0].id, d);
  res.status(201).json({ id: rows[0].id });
});
router.patch('/zones/:id', async (req, res) => {
  const d = parse(z.object(Object.fromEntries(Object.entries(zoneFields).map(([k, v]) => [k, v.optional()]))), req.body, res);
  if (!d) return;
  const id = idParam(req);
  const { sql, vals } = setClause({ name: 'name', description: 'description', delivery_type: 'delivery_type', fee: 'fee', is_active: 'is_active' }, d);
  const { rowCount } = await query(`UPDATE delivery_zones SET ${sql} WHERE id = $1`, [id, ...vals]);
  if (!rowCount) throw new HttpError(404, 'Zone not found.', 'not_found');
  await audit(req, 'zone.update', 'delivery_zone', id, d);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- settings and refund rules
router.get('/settings', async (req, res) => {
  const r = await getRestaurant();
  const rules = await query('SELECT stage, label, refund_percent FROM refund_rules WHERE restaurant_id = $1 ORDER BY id', [r.id]);
  res.json({
    settings: {
      name: r.name, tagline: r.tagline, phone: r.phone, email: r.email, address: r.address, logoUrl: r.logo_url,
      openingTime: String(r.opening_time).slice(0, 5), closingTime: String(r.closing_time).slice(0, 5),
      minDeliveryOrder: r.min_delivery_order, slotMinutes: r.slot_minutes, maxOrdersPerSlot: r.max_orders_per_slot,
    },
    refundRules: rules.rows.map((x) => ({ stage: x.stage, label: x.label, refundPercent: x.refund_percent })),
  });
});

router.patch('/settings', async (req, res) => {
  const d = parse(z.object({
    name: z.string().trim().min(2).max(80).optional(),
    tagline: optText(120).optional(),
    phone: optText(30).optional(),
    email: optText(120).optional(),
    address: optText(200).optional(),
    logo_url: z.string().trim().max(500).refine((v) => v === '' || /^https:\/\//.test(v), 'Logo link must start with https://').optional(),
    opening_time: hhmm.optional(),
    closing_time: hhmm.optional(),
    min_delivery_order: money.optional(),
    slot_minutes: z.number().int().min(10, 'At least 10 minutes').max(120, 'At most 120 minutes').optional(),
    max_orders_per_slot: z.number().int().min(1).max(100).optional(),
  }), req.body, res);
  if (!d) return;
  const r = await getRestaurant();
  const open = d.opening_time ?? String(r.opening_time).slice(0, 5);
  const close = d.closing_time ?? String(r.closing_time).slice(0, 5);
  if (open >= close) throw new HttpError(400, 'Closing time must be after opening time.', 'bad_hours');
  const { sql, vals } = setClause({
    name: 'name', tagline: 'tagline', phone: 'phone', email: 'email', address: 'address', logo_url: 'logo_url',
    opening_time: 'opening_time', closing_time: 'closing_time', min_delivery_order: 'min_delivery_order',
    slot_minutes: 'slot_minutes', max_orders_per_slot: 'max_orders_per_slot',
  }, d);
  await query(`UPDATE restaurants SET ${sql} WHERE id = $1`, [r.id, ...vals]);
  await audit(req, 'settings.update', 'restaurant', r.id, d);
  res.json({ ok: true });
});

router.patch('/refund-rules/:stage', async (req, res) => {
  const d = parse(z.object({ refund_percent: z.number({ message: 'Enter a number' }).int('Whole numbers only').min(0).max(100, 'At most 100') }), req.body, res);
  if (!d) return;
  const r = await getRestaurant();
  const { rowCount } = await query('UPDATE refund_rules SET refund_percent = $3 WHERE restaurant_id = $1 AND stage = $2', [r.id, req.params.stage, d.refund_percent]);
  if (!rowCount) throw new HttpError(404, 'Refund rule not found.', 'not_found');
  await audit(req, 'refund_rule.update', 'refund_rule', req.params.stage, d);
  res.json({ ok: true });
});

module.exports = router;
PLATEFUL_EOF
cat > server/src/routes/adminReports.js <<'PLATEFUL_EOF'
// Admin: sales dashboard and the "smart" suggestions (best sellers, busy hours, stock for tomorrow).
const express = require('express');
const { query } = require('../db');
const { getRestaurant } = require('../util');
const { lusakaToday, addDays } = require('../time');

const router = express.Router();

// Orders that count as sales: paid and not cancelled.
const SOLD = "o.status IN ('placed','accepted','preparing','ready','out_for_delivery','delivered','collected','failed_delivery')";
const LOCAL = "o.placed_at AT TIME ZONE 'Africa/Lusaka'";

router.get('/dashboard', async (req, res) => {
  const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  const today = lusakaToday();
  const from = addDays(today, -(days - 1));
  const r = await getRestaurant();
  const rid = r.id;

  const [sum, daily, top, hours, status, refunds, stock] = await Promise.all([
    query(`SELECT count(*)::int AS orders, COALESCE(sum(o.total),0) AS revenue,
                  count(*) FILTER (WHERE o.order_type = 'delivery')::int AS deliveries,
                  count(*) FILTER (WHERE o.order_type = 'pickup')::int AS pickups
           FROM orders o WHERE o.restaurant_id = $1 AND ${SOLD} AND (${LOCAL})::date >= $2::date`, [rid, from]),
    query(`SELECT (${LOCAL})::date AS day, count(*)::int AS orders, sum(o.total) AS revenue
           FROM orders o WHERE o.restaurant_id = $1 AND ${SOLD} AND (${LOCAL})::date >= $2::date GROUP BY 1 ORDER BY 1`, [rid, from]),
    query(`SELECT i.item_name AS name, sum(i.quantity)::int AS qty, sum(i.line_total) AS revenue
           FROM order_items i JOIN orders o ON o.id = i.order_id
           WHERE o.restaurant_id = $1 AND ${SOLD} AND (${LOCAL})::date >= $2::date
           GROUP BY i.item_name ORDER BY qty DESC, revenue DESC LIMIT 8`, [rid, from]),
    query(`SELECT extract(hour FROM ${LOCAL})::int AS hour, count(*)::int AS orders
           FROM orders o WHERE o.restaurant_id = $1 AND ${SOLD} AND (${LOCAL})::date >= $2::date GROUP BY 1 ORDER BY 1`, [rid, from]),
    query(`SELECT o.status, count(*)::int AS n FROM orders o
           WHERE o.restaurant_id = $1 AND o.status <> 'pending_payment' AND (o.created_at AT TIME ZONE 'Africa/Lusaka')::date >= $2::date GROUP BY 1`, [rid, from]),
    query(`SELECT COALESCE(sum(f.refund_amount),0) AS refunded, count(*)::int AS n FROM refunds f JOIN orders o ON o.id = f.order_id
           WHERE o.restaurant_id = $1 AND (f.created_at AT TIME ZONE 'Africa/Lusaka')::date >= $2::date`, [rid, from]),
    // Suggested stock: units sold on the same weekday as tomorrow over the last 4 weeks, averaged, plus 15% spare.
    query(`WITH t AS (SELECT (($2::date) + 1) AS d)
           SELECT m.id, m.name, m.daily_portions AS current,
                  COALESCE(sum(i.quantity),0)::int AS sold4w,
                  count(DISTINCT (${LOCAL})::date)::int AS days_with_sales
           FROM menu_items m
           LEFT JOIN order_items i ON i.item_id = m.id
           LEFT JOIN orders o ON o.id = i.order_id AND o.restaurant_id = $1 AND ${SOLD}
                AND (${LOCAL})::date >= $2::date - 28 AND (${LOCAL})::date < $2::date
                AND extract(dow FROM ${LOCAL}) = extract(dow FROM (SELECT d FROM t))
           WHERE m.restaurant_id = $1 AND m.daily_portions IS NOT NULL
           GROUP BY m.id ORDER BY m.name`, [rid, today]),
  ]);

  const s = sum.rows[0];
  // Fill in days with no sales so the chart has no gaps.
  const byDay = new Map(daily.rows.map((x) => [String(x.day).slice(0, 10), x]));
  const series = Array.from({ length: days }, (_, i) => {
    const d = addDays(from, i);
    const x = byDay.get(d);
    return { date: d, orders: x ? x.orders : 0, revenue: x ? Number(x.revenue) : 0 };
  });
  const hourMap = new Map(hours.rows.map((x) => [x.hour, x.orders]));
  const busyHours = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: hourMap.get(h) || 0 })).filter((x) => x.orders > 0 || (x.hour >= 8 && x.hour <= 21));

  const stockTips = stock.rows.map((x) => {
    // 4 weeks gives at most 4 matching weekdays; average over the weeks that actually had that weekday.
    const suggested = x.sold4w === 0 ? null : Math.max(1, Math.ceil((x.sold4w / 4) * 1.15));
    return { id: x.id, name: x.name, current: x.current, sold4w: x.sold4w, suggested, enoughData: x.sold4w > 0 };
  });

  res.json({
    days, from, to: today,
    summary: {
      orders: s.orders, revenue: Number(s.revenue), deliveries: s.deliveries, pickups: s.pickups,
      averageOrder: s.orders ? Math.round(Number(s.revenue) / s.orders) : 0,
      refunded: Number(refunds.rows[0].refunded), refundCount: refunds.rows[0].n,
      cancelled: (status.rows.find((x) => x.status === 'cancelled') || { n: 0 }).n,
    },
    series,
    topItems: top.rows.map((x) => ({ name: x.name, qty: x.qty, revenue: Number(x.revenue) })),
    busyHours,
    stockSuggestions: stockTips,
  });
});

module.exports = router;
PLATEFUL_EOF
cat > server/test/admin.test.js <<'PLATEFUL_EOF'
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
PLATEFUL_EOF
cat > client/admin.html <<'PLATEFUL_EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Plateful Admin</title>
  <meta name="theme-color" content="#10261c">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Figtree:wght@400;500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/app.css">
  <link rel="stylesheet" href="/css/staff.css">
  <link rel="stylesheet" href="/css/admin.css">
</head>
<body data-screen="admin">
  <header class="top"><div class="wrap wide">
    <a class="logo" href="/admin.html"><span class="logo-mark" aria-hidden="true"></span>Admin</a>
    <div class="top-r"><span id="live" class="live" hidden>Live</span><button class="account-btn" id="who" type="button" data-action="who">Log in</button></div>
  </div></header>
  <div class="band" aria-hidden="true"></div>
  <main id="app" tabindex="-1"></main>
  <div id="overlay"></div>
  <div id="toast" role="status" aria-live="polite"></div>
  <script type="module" src="/js/admin.js"></script>
</body>
</html>
PLATEFUL_EOF
cat > client/css/admin.css <<'PLATEFUL_EOF'
.admin-nav { position: sticky; top: 56px; z-index: 20; background: var(--paper); border-bottom: 1px solid var(--line); }
.admin-nav .wrap { display: flex; gap: 6px; overflow-x: auto; padding-top: 10px; padding-bottom: 10px; scrollbar-width: none; }
.admin-nav button { flex: none; border: 0; background: transparent; padding: 8px 14px; border-radius: 999px; font-weight: 700; color: var(--muted); }
.admin-nav button[aria-current=page] { background: var(--ink); color: #fff; }
.pagehead { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 22px 0 8px; }
.pagehead h1 { font-size: 28px; font-weight: 800; letter-spacing: -.03em; }
.pagehead .btn { padding: 10px 18px; font-size: 15px; }
.row-end { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
select.small, input.small { width: auto; padding: 8px 12px; }

.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-top: 8px; }
.tile-stat { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; }
.tile-stat .k { color: var(--muted); font-weight: 600; font-size: 14px; }
.tile-stat .v { font-family: var(--font-display); font-weight: 800; font-size: 28px; letter-spacing: -.03em; margin-top: 2px; }
.tile-stat .s { color: var(--muted); font-size: 13px; }

.two { display: grid; gap: 14px; grid-template-columns: 1fr; }
@media (min-width: 860px) { .two { grid-template-columns: 1fr 1fr; } }
.chart { display: flex; align-items: flex-end; gap: 4px; height: 160px; margin-top: 14px; }
.chart .col { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; height: 100%; min-width: 0; }
.chart .b { width: 100%; background: var(--chilli); border-radius: 4px 4px 0 0; min-height: 2px; }
.chart .b.zero { background: var(--line); }
.chart .l { font-size: 11px; color: var(--muted); margin-top: 4px; white-space: nowrap; }
.chart.hours .b { background: var(--ink); }
.chart.hours .col.peak .b { background: var(--maize); }
.hbar { display: grid; grid-template-columns: 1fr auto; gap: 4px 10px; margin-top: 10px; }
.hbar .nm { font-weight: 600; }
.hbar .tr { grid-column: 1 / -1; height: 8px; background: var(--line); border-radius: 4px; overflow: hidden; }
.hbar .tr i { display: block; height: 100%; background: var(--chilli); border-radius: 4px; }

table.t { width: 100%; border-collapse: collapse; margin-top: 8px; }
table.t th { text-align: left; font-size: 13px; color: var(--muted); font-weight: 700; padding: 8px 8px 8px 0; border-bottom: 1px solid var(--line); }
table.t td { padding: 10px 8px 10px 0; border-bottom: 1px solid var(--line); vertical-align: middle; }
table.t tr:last-child td { border-bottom: 0; }
.num { text-align: right; font-variant-numeric: tabular-nums; }

.menu-item { display: grid; grid-template-columns: 1fr auto; gap: 6px 12px; padding: 12px 0; border-bottom: 1px solid var(--line); align-items: center; }
.menu-item:last-child { border-bottom: 0; }
.menu-item .nm { font-weight: 700; }
.menu-item .sub { color: var(--muted); font-size: 14px; }
.menu-item.hidden-item .nm { opacity: .5; text-decoration: line-through; }
.switch { position: relative; display: inline-block; width: 44px; height: 26px; flex: none; }
.switch input { position: absolute; opacity: 0; inset: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.switch i { position: absolute; inset: 0; background: var(--line); border-radius: 999px; transition: background .15s; pointer-events: none; }
.switch i::after { content: ""; position: absolute; width: 20px; height: 20px; left: 3px; top: 3px; border-radius: 50%; background: #fff; transition: transform .15s; }
.switch input:checked + i { background: var(--leaf); }
.switch input:checked + i::after { transform: translateX(18px); }
.switch input:focus-visible + i { outline: 3px solid var(--maize); }
.formgrid { display: grid; gap: 0 14px; grid-template-columns: 1fr 1fr; }
.formgrid .full { grid-column: 1 / -1; }
.opt-row { display: grid; grid-template-columns: 1fr 90px auto; gap: 8px; align-items: center; padding: 6px 0; }
.stat-neg { color: var(--chilli); }
.note-line { color: var(--muted); font-size: 14px; margin-top: 8px; }
.sheet.wide { max-width: 640px; }

table.t th.num { text-align: right; }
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
PLATEFUL_EOF
cat > client/js/util.js <<'PLATEFUL_EOF'
// Small helpers shared by the pages.
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const money = (n) => 'K' + (Number.isInteger(Number(n)) ? Number(n).toLocaleString('en-US') : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const pad = (n) => String(n).padStart(2, '0');
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;

const TZ = 'Africa/Lusaka'; // UTC+2, no daylight saving
const fmt = (opts, locale = 'en-GB') => new Intl.DateTimeFormat(locale, { timeZone: TZ, ...opts });

export const todayLusaka = () => fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA').format(new Date());
export const fmtTime = (iso) => fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
export const fmtDayOf = (iso) => fmt({ weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso)).replace(',', '');
export const fmtDate = (date) => fmtDayOf(date + 'T12:00:00+02:00'); // 'YYYY-MM-DD' to 'Fri 23 Oct'
export const fmtDateTime = (iso) => `${fmtDayOf(iso)}, ${fmtTime(iso)}`;
export const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':'); return Number(h) * 60 + Number(m); };
export const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

// Browser storage can be blocked or empty, so every use is wrapped.
export const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ } },
  remove(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } },
};

export const uuid = () =>
  (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
PLATEFUL_EOF
cat > client/js/admin.js <<'PLATEFUL_EOF'
import { api } from './api.js';
import { esc, money, store, todayLusaka, addDays, fmtDate } from './util.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const DEMO = ['localhost', '127.0.0.1'].includes(location.hostname) || location.hash.includes('demo');
const TABS = [['dashboard', 'Dashboard'], ['menu', 'Menu and stock'], ['zones', 'Delivery areas'], ['settings', 'Settings'], ['staff', 'Staff']];
const A = { user: null, tab: store.get('pf.adminTab', 'dashboard'), date: todayLusaka(), days: 7, menu: null, zones: null, settings: null, staff: null, dash: null };

const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); };
const showErr = (el, msg) => { if (el) el.innerHTML = `<p class="alert error" role="alert">${esc(msg)}</p>`; };
function busy(btn, on) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin"></span>'; }
  else { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }
}
const num = (v) => (String(v).trim() === '' ? undefined : Number(v));

function openSheet(html, wide) {
  $('#overlay').innerHTML = `<div class="overlay" data-action="bg"><div class="sheet ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const f = $('#overlay').querySelector('input:not([type=checkbox]), textarea, select'); if (f) f.focus();
}
const closeSheet = () => { $('#overlay').innerHTML = ''; document.body.style.overflow = ''; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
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
      <div class="row-end"><label for="range" class="sr">Period</label><select id="range" class="small" data-change="range">${[7, 14, 30].map((n) => `<option value="${n}" ${n === d.days ? 'selected' : ''}>Last ${n} days</option>`).join('')}</select></div></div>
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
  return `<div class="menu-item ${i.isAvailable ? '' : 'hidden-item'}">
    <div><div class="nm">${esc(i.name)} · ${money(i.price)}</div><div class="sub">${stock}</div></div>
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
      <div class="full">${field('f-img', 'Picture link (optional)', `<input id="f-img" name="image_url" type="text" placeholder="https://…" value="${esc(it.imageUrl || '')}">`, 'Without a picture, the menu shows a coloured tile.')}</div>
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
PLATEFUL_EOF

python3 - <<'PY'
p = 'server/src/routes/admin.js'
s = open(p).read()
if 'adminCatalog' not in s:
    s = s.replace("router.use(requireRole('admin')); // every route below is admin-only",
                  "router.use(requireRole('admin')); // every route below is admin-only\nrouter.use(require('./adminCatalog'));\nrouter.use(require('./adminReports'));", 1)
    open(p, 'w').write(s)
    print('admin routes connected')
else:
    print('admin routes already connected')
PY
cd server
node --check src/routes/adminCatalog.js && node --check src/routes/adminReports.js && node --check src/routes/admin.js && echo "OK"
echo "Run the tests:  npm test      Then restart the server and open http://localhost:4000/admin.html"
