// "You may also like": suggestions worked out from past orders.
//   1. items often bought together with what is in the cart
//   2. the customer's own favourites (when logged in)
//   3. what is selling best in the last 30 days
// The browser checks which of these are on today's menu, so this route only says what and why.
const express = require('express');
const { query } = require('../db');
const { getRestaurant } = require('../util');

const router = express.Router();
const SOLD = "o.status IN ('placed','accepted','preparing','ready','out_for_delivery','awaiting_confirmation','delivered','collected')";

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
