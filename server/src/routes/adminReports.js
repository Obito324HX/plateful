// Admin: sales dashboard and the "smart" suggestions (best sellers, busy hours, stock for tomorrow).
const express = require('express');
const { query } = require('../db');
const { getRestaurant } = require('../util');
const { lusakaToday, addDays } = require('../time');

const router = express.Router();

// Orders that count as sales: paid and not cancelled.
const SOLD = "o.status IN ('placed','accepted','preparing','ready','out_for_delivery','awaiting_confirmation','delivered','collected','failed_delivery','disputed')";
const LOCAL = "o.placed_at AT TIME ZONE 'Africa/Lusaka'";

// AUTO-ORDERS-TAB
// Every order that has been paid, with its payment state, from the moment it is paid (before the kitchen accepts it)
// until it is finished or refunded. Filter: all | waiting (paid, kitchen has not accepted yet) | refunds.
router.get('/orders', async (req, res) => {
  const filter = ['waiting', 'refunds', 'attention'].includes(req.query.filter) ? req.query.filter : 'all';
  const rid = (await getRestaurant()).id;
  await require('../services/orders').autoConfirmDeliveries();
  const where = filter === 'waiting'
    ? "AND o.status = 'placed'"
    : filter === 'attention'
      ? "AND o.status IN ('disputed','awaiting_confirmation')"
    : filter === 'refunds'
      ? "AND (f.n > 0 OR (o.status = 'cancelled' AND p.status IN ('paid','partially_refunded','refunded')))"
      : '';
  const [list, waiting, attention] = await Promise.all([
    query(`SELECT o.id, o.order_no, o.status, o.order_type, o.total, o.created_at, o.placed_at, o.cancel_reason, o.delivered_claimed_at, o.delivery_confirmed_by, o.dispute_reason,
                  u.full_name AS customer, p.method, p.status AS pay_status,
                  COALESCE(f.refunded, 0) AS refunded, COALESCE(f.held, 0) AS held, f.n AS refund_n
           FROM orders o
           JOIN users u ON u.id = o.customer_id
           LEFT JOIN LATERAL (SELECT x.method, x.status FROM payments x WHERE x.order_id = o.id
                              ORDER BY (x.status IN ('paid','partially_refunded','refunded')) DESC, x.id DESC LIMIT 1) p ON TRUE
           LEFT JOIN LATERAL (SELECT sum(r.refund_amount) AS refunded, sum(r.held_amount) AS held, count(*)::int AS n
                              FROM refunds r WHERE r.order_id = o.id) f ON TRUE
           WHERE o.restaurant_id = $1 AND o.status <> 'pending_payment' ${where}
           ORDER BY COALESCE(o.placed_at, o.created_at) DESC LIMIT 100`, [rid]),
    query("SELECT count(*)::int AS n FROM orders WHERE restaurant_id = $1 AND status = 'placed'", [rid]),
    query("SELECT count(*)::int AS n FROM orders WHERE restaurant_id = $1 AND status IN ('disputed','awaiting_confirmation')", [rid]),
  ]);
  const orders = list.rows.map((r) => {
    const paid = ['paid', 'partially_refunded', 'refunded'].includes(r.pay_status);
    let paymentState = 'unpaid';
    if (r.refund_n > 0) paymentState = 'refunded';
    else if (r.status === 'cancelled') paymentState = paid ? 'refund_due' : 'unpaid';
    else if (paid) paymentState = r.status === 'placed' ? 'waiting' : 'paid';
    else if (r.method === 'cash') paymentState = 'cash';
    return {
      id: r.id, orderNo: r.order_no, status: r.status, orderType: r.order_type, total: Number(r.total),
      placedAt: r.placed_at || r.created_at, cancelReason: r.cancel_reason, customer: r.customer,
      method: r.method, paymentState, refunded: Number(r.refunded), held: Number(r.held),
      deliveredClaimedAt: r.delivered_claimed_at, deliveryConfirmedBy: r.delivery_confirmed_by, disputeReason: r.dispute_reason,
    };
  });
  res.json({ filter, waiting: waiting.rows[0].n, attention: attention.rows[0].n, orders });
});

router.get('/dashboard', async (req, res) => {
  const days = [1, 7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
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
