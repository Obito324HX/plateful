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
