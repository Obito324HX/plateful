const express = require('express');
const { query } = require('../db');
const { getRestaurant } = require('../util');
const { lusakaToday, isOpenNow, isValidDate, daysBetween } = require('../time');

const router = express.Router();

router.get('/restaurant', async (req, res) => {
  const r = await getRestaurant();
  if (!r) return res.status(404).json({ error: 'Restaurant not set up yet.' });
  const rules = await query(
    'SELECT stage, label, refund_percent FROM refund_rules WHERE restaurant_id = $1 ORDER BY id',
    [r.id]
  );
  res.json({
    restaurant: {
      id: r.id, name: r.name, tagline: r.tagline, phone: r.phone, email: r.email, address: r.address,
      logoUrl: r.logo_url, currency: r.currency,
      openingTime: String(r.opening_time).slice(0, 5), closingTime: String(r.closing_time).slice(0, 5),
      minDeliveryOrder: r.min_delivery_order, slotMinutes: r.slot_minutes,
      isOpen: isOpenNow(r.opening_time, r.closing_time),
      cardEnabled: require('../services/stripe').enabled(),
    },
    refundRules: rules.rows.map((x) => ({ stage: x.stage, label: x.label, refundPercent: x.refund_percent })),
  });
});

router.get('/zones', async (req, res) => {
  const r = await getRestaurant();
  if (!r) return res.json({ zones: [] });
  const { rows } = await query(
    `SELECT id, name, description, delivery_type, fee FROM delivery_zones
     WHERE restaurant_id = $1 AND is_active ORDER BY sort_order, id`,
    [r.id]
  );
  res.json({
    zones: rows.map((z) => ({
      id: z.id, name: z.name, description: z.description, deliveryType: z.delivery_type, fee: z.fee,
    })),
  });
});

// The menu for one date (default today). Stock is counted per date, so tomorrow's menu
// shows tomorrow's portions. Items with no portions left for that date show as unavailable.
router.get('/menu', async (req, res) => {
  const today = lusakaToday();
  const date = req.query.date ? String(req.query.date) : today;
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must look like 2026-10-23.' });
  const ahead = daysBetween(today, date);
  if (ahead < 0 || ahead > 7) {
    return res.status(400).json({ error: 'You can only view the menu for today and the next 7 days.' });
  }

  const r = await getRestaurant();
  if (!r) return res.json({ date, categories: [] });

  const cats = await query(
    'SELECT id, name FROM categories WHERE restaurant_id = $1 AND is_active ORDER BY sort_order, id',
    [r.id]
  );
  const items = await query(
    `SELECT m.id, m.category_id, m.name, m.description, m.price, m.image_url, m.is_available,
            m.daily_portions, m.low_stock_threshold, m.prep_minutes, s.portions_left
     FROM menu_items m
     LEFT JOIN item_daily_stock s ON s.item_id = m.id AND s.stock_date = $2
     WHERE m.restaurant_id = $1
     ORDER BY m.sort_order, m.id`,
    [r.id, date]
  );
  const ids = items.rows.map((i) => i.id);
  const opts = ids.length
    ? await query('SELECT id, item_id, name, extra_price FROM item_options WHERE is_active AND item_id = ANY($1) ORDER BY id', [ids])
    : { rows: [] };

  const shaped = items.rows.map((m) => {
    const tracked = m.daily_portions !== null;
    const left = tracked ? (m.portions_left !== null ? m.portions_left : m.daily_portions) : null;
    const available = m.is_available && (!tracked || left > 0);
    const lowStock = tracked && left > 0 && left <= m.low_stock_threshold;
    return {
      id: m.id, categoryId: m.category_id, name: m.name, description: m.description, price: m.price,
      imageUrl: m.image_url, available, soldOut: m.is_available && tracked && left === 0,
      lowStock, portionsLeft: lowStock ? left : null, prepMinutes: m.prep_minutes,
      options: opts.rows.filter((o) => o.item_id === m.id).map((o) => ({ id: o.id, name: o.name, extraPrice: o.extra_price })),
    };
  });

  res.json({
    date,
    categories: cats.rows
      .map((c) => ({ id: c.id, name: c.name, items: shaped.filter((i) => i.categoryId === c.id) }))
      .filter((c) => c.items.length > 0),
  });
});

module.exports = router;
