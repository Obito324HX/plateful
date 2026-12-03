const { query, tx } = require('../db');
const cfg = require('../config');
const { HttpError } = require('../errors');
const { toCents, fromCents, refundCents } = require('./money');
const stock = require('./stock');
const payments = require('./payments');
const { checkSlot, hhmm } = require('./schedule');
const { computeEstimate } = require('./eta');
const { lusakaParts, lusakaToday, isOpenNow, toMinutes } = require('../time');

const METHOD_NAME = { mtn: 'MTN Mobile Money', airtel: 'Airtel Money', zamtel: 'Zamtel Kwacha' };
// How long a customer has to answer "did you get your order?" before it is confirmed automatically.
const CONFIRM_MINUTES = Number(process.env.DELIVERY_CONFIRM_MINUTES) || 10;

// Which role may move an order from one status to the next.
const TRANSITIONS = {
  placed: { accepted: ['kitchen', 'admin'] },
  accepted: { preparing: ['kitchen', 'admin'] },
  preparing: { ready: ['kitchen', 'admin'] },
  ready: {
    collected: ['kitchen', 'admin'],                       // pickup orders only
    out_for_delivery: ['rider', 'kitchen', 'admin'],       // delivery orders only
  },
  out_for_delivery: {
    delivered: ['rider', 'kitchen', 'admin'],
    failed_delivery: ['rider', 'kitchen', 'admin'],
  },
};

const ORDER_SELECT = `
  SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
         z.name AS zone_name, z.delivery_type AS zone_type
  FROM orders o
  JOIN users u ON u.id = o.customer_id
  LEFT JOIN delivery_zones z ON z.id = o.zone_id`;

async function addHistory(c, orderId, status, userId, note) {
  await c.query(
    'INSERT INTO order_status_history (order_id, status, changed_by, note) VALUES ($1,$2,$3,$4)',
    [orderId, status, userId || null, note || null]
  );
}

// ---------- reading orders ----------
async function hydrate(rows, forStaff) {
  if (!rows.length) return [];
  const ids = rows.map((o) => o.id);
  const [items, history, pays, refunds] = await Promise.all([
    query('SELECT * FROM order_items WHERE order_id = ANY($1) ORDER BY id', [ids]),
    query('SELECT order_id, status, note, created_at FROM order_status_history WHERE order_id = ANY($1) ORDER BY id', [ids]),
    query(
      `SELECT DISTINCT ON (order_id) * FROM payments WHERE order_id = ANY($1)
       ORDER BY order_id, (status IN ('paid','partially_refunded','refunded')) DESC, id DESC`,
      [ids]
    ),
    query('SELECT * FROM refunds WHERE order_id = ANY($1) ORDER BY id', [ids]),
  ]);
  const by = (r) => r.rows.reduce((m, x) => ((m[x.order_id] = m[x.order_id] || []).push(x), m), {});
  const itemsBy = by(items), histBy = by(history), payBy = by(pays), refBy = by(refunds);

  return rows.map((o) => {
    const p = (payBy[o.id] || [])[0];
    const rf = (refBy[o.id] || []).slice(-1)[0];
    return {
      id: o.id,
      orderNo: o.order_no,
      status: o.status,
      orderType: o.order_type,
      scheduledFor: o.scheduled_for,
      customer: forStaff ? { name: o.customer_name, phone: o.customer_phone } : undefined,
      deliveryAddress: o.delivery_address,
      deliveryNotes: o.delivery_notes,
      zone: o.zone_name ? { name: o.zone_name, type: o.zone_type } : null,
      riderId: o.rider_id,
      subtotal: o.subtotal,
      deliveryFee: o.delivery_fee,
      total: o.total,
      customerNote: o.customer_note,
      estimatedReadyAt: o.estimated_ready_at,
      placedAt: o.placed_at,
      createdAt: o.created_at,
      cancelReason: o.cancel_reason,
      deliveredClaimedAt: o.delivered_claimed_at,
      deliveryConfirmedBy: o.delivery_confirmed_by,
      disputeReason: o.dispute_reason,
      autoConfirmAt: o.status === 'awaiting_confirmation' && o.delivered_claimed_at ? new Date(o.delivered_claimed_at.getTime() + CONFIRM_MINUTES * 60000) : null,
      paymentDeadline: o.status === 'pending_payment'
        ? new Date(o.created_at.getTime() + cfg.paymentWindowMinutes * 60000) : null,
      items: (itemsBy[o.id] || []).map((i) => ({
        name: i.item_name, quantity: i.quantity, unitPrice: i.unit_price, options: i.options, lineTotal: i.line_total,
      })),
      payment: p ? {
        method: p.method, status: p.status, amount: p.amount, reference: p.provider_ref,
        phone: payments.maskMsisdn(p.msisdn), failureReason: p.failure_reason, paidAt: p.paid_at,
      } : null,
      refund: rf ? { refundAmount: rf.refund_amount, heldAmount: rf.held_amount, stage: rf.stage, reason: rf.reason, createdAt: rf.created_at } : null,
      history: (histBy[o.id] || []).map((h) => ({ status: h.status, note: h.note, at: h.created_at })),
    };
  });
}

async function getOrder(user, id) {
  await autoConfirmDeliveries();
  const forStaff = user.role !== 'customer';
  const sql = `${ORDER_SELECT} WHERE o.id = $1` + (forStaff ? '' : ' AND o.customer_id = $2');
  const { rows } = await query(sql, forStaff ? [id] : [id, user.id]);
  if (!rows[0]) throw new HttpError(404, 'Order not found.', 'not_found');
  return (await hydrate(rows, forStaff))[0];
}

async function listMine(user) {
  await autoConfirmDeliveries();
  const { rows } = await query(`${ORDER_SELECT} WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 50`, [user.id]);
  return hydrate(rows, false);
}

// Kitchen screen. "active" = what to cook today. "scheduled" = paid orders for a later day.
async function kitchenList(view) {
  await autoConfirmDeliveries();
  const today = lusakaToday();
  const where = view === 'scheduled'
    ? "o.status IN ('placed','accepted') AND o.scheduled_for IS NOT NULL AND (o.scheduled_for AT TIME ZONE 'Africa/Lusaka')::date > $1::date"
    : "((o.status IN ('placed','accepted','preparing','ready') AND (o.scheduled_for IS NULL OR (o.scheduled_for AT TIME ZONE 'Africa/Lusaka')::date <= $1::date)) OR (o.status IN ('out_for_delivery','awaiting_confirmation') AND z.delivery_type = 'courier'))";
  const { rows } = await query(`${ORDER_SELECT} WHERE ${where} ORDER BY COALESCE(o.scheduled_for, o.placed_at), o.id`, [today]);
  return hydrate(rows, true);
}

// Rider screen: delivery orders ready to collect, plus this rider's deliveries in progress.
async function riderList(user) {
  await autoConfirmDeliveries();
  const { rows } = await query(
    `${ORDER_SELECT}
     WHERE o.order_type = 'delivery' AND z.delivery_type = 'own_rider'
       AND ((o.status = 'ready' AND o.rider_id IS NULL) OR (o.status IN ('out_for_delivery','awaiting_confirmation') AND o.rider_id = $1))
     ORDER BY o.placed_at, o.id`,
    [user.id]
  );
  return hydrate(rows, true);
}

// ---------- creating an order ----------
async function createOrder(user, restaurant, d) {
  await expireStalePayments();

  // Everything is priced from the database. Prices sent by the browser are never used.
  const itemIds = [...new Set(d.items.map((i) => i.item_id))];
  const itemRows = (await query(
    'SELECT id, name, price, is_available, daily_portions FROM menu_items WHERE restaurant_id = $1 AND id = ANY($2)',
    [restaurant.id, itemIds]
  )).rows;
  const itemById = new Map(itemRows.map((r) => [r.id, r]));
  const optIds = [...new Set(d.items.flatMap((i) => i.option_ids))];
  const optRows = optIds.length
    ? (await query('SELECT id, item_id, name, extra_price FROM item_options WHERE is_active AND id = ANY($1)', [optIds])).rows
    : [];
  const optById = new Map(optRows.map((o) => [o.id, o]));

  const lines = [];
  let subtotalC = 0;
  for (const it of d.items) {
    const m = itemById.get(it.item_id);
    if (!m) throw new HttpError(400, 'One of the items in your cart no longer exists.', 'bad_item');
    if (!m.is_available) throw new HttpError(409, `"${m.name}" is not available right now.`, 'unavailable');
    const opts = [];
    for (const oid of new Set(it.option_ids)) {
      const o = optById.get(oid);
      if (!o || o.item_id !== m.id) throw new HttpError(400, `One of the extras chosen for "${m.name}" is not valid.`, 'bad_option');
      opts.push({ id: o.id, name: o.name, extraPrice: o.extra_price });
    }
    const unitC = toCents(m.price) + opts.reduce((s, o) => s + toCents(o.extraPrice), 0);
    subtotalC += unitC * it.quantity;
    lines.push({ item_id: m.id, name: m.name, daily_portions: m.daily_portions, quantity: it.quantity, unitC, opts });
  }

  let zone = null;
  let feeC = 0;
  if (d.order_type === 'delivery') {
    if (!d.zone_id || !d.delivery_address) {
      throw new HttpError(400, 'Choose a delivery area and enter your delivery address.', 'delivery_details');
    }
    zone = (await query(
      'SELECT * FROM delivery_zones WHERE id = $1 AND restaurant_id = $2 AND is_active',
      [d.zone_id, restaurant.id]
    )).rows[0];
    if (!zone) throw new HttpError(400, 'That delivery area is not available.', 'bad_zone');
    feeC = toCents(zone.fee);
    if (subtotalC < toCents(restaurant.min_delivery_order)) {
      throw new HttpError(400, `The minimum order for delivery is K${restaurant.min_delivery_order}.`, 'below_minimum');
    }
  }

  // When is it for? Now (only while open) or a chosen time slot.
  let scheduledFor = null;
  let stockDate;
  if (d.scheduled_for) {
    const slot = checkSlot(restaurant, d.scheduled_for);
    scheduledFor = slot.time;
    stockDate = slot.date;
  } else {
    if (!isOpenNow(restaurant.opening_time, restaurant.closing_time)) {
      throw new HttpError(
        409,
        `We are closed right now (open ${hhmm(toMinutes(restaurant.opening_time))} to ${hhmm(toMinutes(restaurant.closing_time))}). Please choose a time slot for later.`,
        'closed'
      );
    }
    stockDate = lusakaToday();
  }

  const id = await tx(async (c) => {
    if (scheduledFor) {
      // One at a time per slot, so the slot limit cannot be beaten by two simultaneous orders.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', ['slot:' + scheduledFor.toISOString()]);
      const n = await c.query(
        "SELECT count(*)::int AS n FROM orders WHERE restaurant_id = $1 AND scheduled_for = $2 AND status <> 'cancelled'",
        [restaurant.id, scheduledFor]
      );
      if (n.rows[0].n >= restaurant.max_orders_per_slot) {
        throw new HttpError(409, 'That time slot is full. Please choose another.', 'slot_full');
      }
    }
    const o = await c.query(
      `INSERT INTO orders (restaurant_id, customer_id, order_type, scheduled_for, zone_id, delivery_address,
                           delivery_notes, subtotal, delivery_fee, total, customer_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [restaurant.id, user.id, d.order_type, scheduledFor, zone ? zone.id : null,
       zone ? d.delivery_address : null, zone ? d.delivery_notes || null : null,
       fromCents(subtotalC), fromCents(feeC), fromCents(subtotalC + feeC), d.customer_note || null]
    );
    const orderId = o.rows[0].id;
    for (const l of lines) {
      await c.query(
        'INSERT INTO order_items (order_id, item_id, item_name, unit_price, quantity, options, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [orderId, l.item_id, l.name, fromCents(l.unitC), l.quantity, JSON.stringify(l.opts), fromCents(l.unitC * l.quantity)]
      );
    }
    await stock.reserveStock(c, lines, stockDate, orderId);
    await addHistory(c, orderId, 'pending_payment', user.id, 'Order created, waiting for payment');
    return orderId;
  });
  return getOrder(user, id);
}

// ---------- paying ----------
async function estimateReadyAt(c, o) {
  if (o.scheduled_for) return o.scheduled_for;
  const prep = await c.query(
    'SELECT COALESCE(MAX(m.prep_minutes), 15) AS prep FROM order_items oi JOIN menu_items m ON m.id = oi.item_id WHERE oi.order_id = $1',
    [o.id]
  );
  const ahead = await c.query(
    "SELECT count(*)::int AS n FROM orders WHERE status IN ('placed','accepted','preparing') AND scheduled_for IS NULL AND id <> $1",
    [o.id]
  );
  // How fast has the kitchen really been? Average minutes from "placed" to "ready" over the last 14 days.
  const seen = await c.query(
    `SELECT avg(extract(epoch FROM (r.created_at - p.created_at)) / 60) AS avg_min, count(*)::int AS n
       FROM order_status_history p
       JOIN order_status_history r ON r.order_id = p.order_id AND r.status = 'ready'
       JOIN orders x ON x.id = p.order_id
      WHERE p.status = 'placed' AND x.scheduled_for IS NULL
        AND r.created_at > p.created_at AND r.created_at > now() - interval '14 days'`
  );
  const { minutes } = computeEstimate({
    itemPrep: prep.rows[0].prep,
    ahead: ahead.rows[0].n,
    observedAvg: seen.rows[0].avg_min == null ? null : Number(seen.rows[0].avg_min),
    samples: seen.rows[0].n,
  });
  return new Date(Date.now() + minutes * 60000);
}

async function markPlaced(c, o, userId, note) {
  const eta = await estimateReadyAt(c, o);
  await c.query("UPDATE orders SET status = 'placed', placed_at = now(), estimated_ready_at = $2, updated_at = now() WHERE id = $1", [o.id, eta]);
  await addHistory(c, o.id, 'placed', userId, note);
}

async function payOrder(user, orderId, d) {
  const result = await tx(async (c) => {
    // Lock the order so two payments for it can never run at the same time.
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE', [orderId, user.id])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');

    const key = d.idempotency_key ? `${o.id}:${d.idempotency_key}` : null;
    if (key) {
      // The same request sent again (for example after a bad connection): return the earlier result, do not charge twice.
      const prev = (await c.query('SELECT * FROM payments WHERE idempotency_key = $1', [key])).rows[0];
      if (prev) return { payment: prev };
    }
    if (o.status !== 'pending_payment') throw new HttpError(409, 'This order is not waiting for payment.', 'not_pending');
    if (Date.now() - o.created_at.getTime() > cfg.paymentWindowMinutes * 60000) {
      throw new HttpError(409, 'The payment time has run out. Please place the order again.', 'expired');
    }

    const insertPayment = async (fields) => (await c.query(
      `INSERT INTO payments (order_id, method, amount, status, provider_ref, idempotency_key, msisdn, failure_reason, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [o.id, d.method, o.total, fields.status, fields.providerRef || null, key, fields.msisdn || null,
       fields.reason || null, fields.status === 'paid' ? new Date() : null]
    )).rows[0];

    if (d.method === 'cash') {
      if (o.order_type !== 'pickup') {
        throw new HttpError(400, 'Cash is only accepted for pickup orders. Please pay with mobile money for delivery.', 'cash_pickup_only');
      }
      const payment = await insertPayment({ status: 'pending' });
      await markPlaced(c, o, user.id, 'Pickup order placed. Cash to be paid at the counter');
      return { payment };
    }
    if (d.method === 'card') throw new HttpError(501, 'Card payments are not switched on yet.', 'card_unavailable');

    const msisdn = payments.normalizeMsisdn(d.msisdn);
    if (!msisdn || !payments.prefixMatches(d.method, msisdn)) {
      throw new HttpError(400, `Enter a valid ${METHOD_NAME[d.method]} number.`, 'bad_msisdn');
    }
    const res = await payments.charge({ method: d.method, amount: o.total, msisdn });
    const payment = await insertPayment({ status: res.status, providerRef: res.providerRef, reason: res.reason, msisdn });
    if (res.status === 'paid') await markPlaced(c, o, user.id, `Paid with ${METHOD_NAME[d.method]}`);
    return { payment };
  });
  return { payment: result.payment, order: await getOrder(user, orderId) };
}

// ---------- cancelling and refunds ----------
// Works out the refund for a paid order from the stage it had reached, sends it back, and records it.
async function applyRefund(c, o, stage, userId, reason, forcePercent) {
  const rule = (await c.query('SELECT refund_percent FROM refund_rules WHERE restaurant_id = $1 AND stage = $2', [o.restaurant_id, stage])).rows[0];
  const percent = forcePercent !== undefined ? forcePercent : (rule ? rule.refund_percent : 0);
  const pay = (await c.query("SELECT * FROM payments WHERE order_id = $1 AND status = 'paid' FOR UPDATE", [o.id])).rows[0];
  if (!pay) {
    // Cash order that was never paid: nothing to refund.
    await c.query("UPDATE payments SET status = 'failed', failure_reason = 'Order cancelled' WHERE order_id = $1 AND status = 'pending'", [o.id]);
    return null;
  }
  const totalC = toCents(pay.amount);
  const refundC = refundCents(totalC, percent);
  const heldC = totalC - refundC;
  if (refundC > 0) {
    const rf = await payments.refund({ method: pay.method, providerRef: pay.provider_ref, paymentRef: pay.provider_payment_ref, amount: fromCents(refundC) });
    if (rf.status !== 'refunded') throw new HttpError(502, 'The refund could not be processed, so nothing was cancelled. Please try again.', 'refund_failed');
  }
  await c.query(
    'INSERT INTO refunds (payment_id, order_id, stage, refund_amount, held_amount, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [pay.id, o.id, stage, fromCents(refundC), fromCents(heldC), reason || null, userId]
  );
  await c.query('UPDATE payments SET status = $2 WHERE id = $1', [pay.id, refundC === totalC ? 'refunded' : refundC > 0 ? 'partially_refunded' : 'paid']);
  return { refundC, heldC };
}

async function finishCancel(c, o, userId, reason, outcome) {
  await c.query("UPDATE orders SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3, updated_at = now() WHERE id = $1", [o.id, userId, reason || null]);
  const money = outcome ? ` Refund K${fromCents(outcome.refundC).toFixed(2)}, held K${fromCents(outcome.heldC).toFixed(2)}.` : '';
  await addHistory(c, o.id, 'cancelled', userId, (reason || 'Cancelled') + money);
}

async function cancelByCustomer(user, orderId, reason) {
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE', [orderId, user.id])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
    if (!['pending_payment', 'placed', 'accepted', 'preparing'].includes(o.status)) {
      const late = o.status === 'ready' || o.status === 'out_for_delivery';
      throw new HttpError(409, late ? 'It is too late to cancel this order. Please contact the restaurant.' : 'This order can no longer be cancelled.', 'too_late');
    }
    if (o.status === 'pending_payment') {
      await stock.releaseStock(c, o.id);
      return finishCancel(c, o, user.id, reason || 'Cancelled before payment', null);
    }
    const outcome = await applyRefund(c, o, o.status, user.id, reason);
    // Food that has not been started goes back on the shelf. Once cooking has begun, it does not.
    if (o.status !== 'preparing') await stock.releaseStock(c, o.id);
    await finishCancel(c, o, user.id, reason || 'Cancelled by customer', outcome);
  });
  return getOrder(user, orderId);
}

// The restaurant cancels (for example an item ran out): the customer gets everything back.
async function rejectByRestaurant(user, orderId, reason) {
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
    if (!['placed', 'accepted', 'preparing', 'ready'].includes(o.status)) {
      throw new HttpError(409, 'This order can no longer be cancelled by the restaurant.', 'bad_state');
    }
    const outcome = await applyRefund(c, o, 'restaurant_cancelled', user.id, reason);
    // Stock is not released automatically: if an item ran out, staff adjust the stock by hand.
    await finishCancel(c, o, user.id, `Cancelled by the restaurant: ${reason}`, outcome);
  });
  return getOrder(user, orderId);
}

// ---------- kitchen and rider steps ----------
async function advanceStatus(user, orderId, to, note) {
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');

    const roles = TRANSITIONS[o.status] && TRANSITIONS[o.status][to];
    if (!roles) throw new HttpError(409, `An order that is "${o.status}" cannot be moved to "${to}".`, 'bad_transition');
    if (!roles.includes(user.role)) throw new HttpError(403, 'You do not have permission to do that step.', 'forbidden');
    if (to === 'collected' && o.order_type !== 'pickup') throw new HttpError(409, 'Only pickup orders can be marked as collected.', 'bad_transition');
    if (to === 'out_for_delivery' && o.order_type !== 'delivery') throw new HttpError(409, 'Only delivery orders can go out for delivery.', 'bad_transition');

    let zoneType = null;
    if (o.zone_id) zoneType = (await c.query('SELECT delivery_type FROM delivery_zones WHERE id = $1', [o.zone_id])).rows[0].delivery_type;

    if (user.role === 'rider') {
      if (zoneType !== 'own_rider') throw new HttpError(403, 'This order is delivered by courier, not by our riders.', 'forbidden');
      if (o.rider_id && o.rider_id !== user.id) throw new HttpError(403, 'This order is assigned to another rider.', 'forbidden');
    }
    if (to === 'accepted' && o.scheduled_for && lusakaParts(o.scheduled_for).date > lusakaToday()) {
      throw new HttpError(409, `This order is scheduled for ${lusakaParts(o.scheduled_for).date}. You can accept it on that day.`, 'too_early');
    }

    // A delivery is not finished when the rider says so: the customer confirms it. Only the admin can finish it directly.
    const target = to === 'delivered' && o.order_type === 'delivery' && user.role !== 'admin' ? 'awaiting_confirmation' : to;
    const claimed = target === 'awaiting_confirmation';
    const byAdmin = to === 'delivered' && o.order_type === 'delivery' && user.role === 'admin';
    await c.query(
      `UPDATE orders SET status = $2, rider_id = COALESCE($3, rider_id),
              delivered_claimed_at = CASE WHEN $4::boolean THEN now() ELSE delivered_claimed_at END,
              delivery_confirmed_by = CASE WHEN $5::boolean THEN 'admin' ELSE delivery_confirmed_by END,
              updated_at = now() WHERE id = $1`,
      [o.id, target, to === 'out_for_delivery' && user.role === 'rider' ? user.id : null, claimed, byAdmin]
    );
    if (to === 'collected') {
      await c.query("UPDATE payments SET status = 'paid', paid_at = now() WHERE order_id = $1 AND method = 'cash' AND status = 'pending'", [o.id]);
    }
    if (o.status === 'out_for_delivery' && to !== 'out_for_delivery') await c.query('DELETE FROM rider_locations WHERE order_id = $1', [o.id]);
    await addHistory(c, o.id, target, user.id, note || (claimed ? (user.role === 'rider' ? 'The rider says it was delivered' : 'Marked as delivered, waiting for the customer to confirm') : undefined));
  });
  return getOrder(user, orderId);
}

// ---------- delivery confirmation ----------
// The rider says "delivered". The customer then confirms it, or reports a problem. If the customer says nothing
// for CONFIRM_MINUTES, it is confirmed automatically. The admin can settle a problem: mark it delivered, or refund in full.
const PROBLEMS = { not_received: 'The customer says they did not receive it', wrong_order: 'The customer says it was the wrong order' };

async function autoConfirmDeliveries() {
  const stale = await query(
    "SELECT id FROM orders WHERE status = 'awaiting_confirmation' AND delivered_claimed_at < now() - make_interval(mins => $1::int)",
    [CONFIRM_MINUTES]
  );
  for (const { id } of stale.rows) {
    await tx(async (c) => {
      const o = (await c.query("SELECT id FROM orders WHERE id = $1 AND status = 'awaiting_confirmation' FOR UPDATE", [id])).rows[0];
      if (!o) return;
      await c.query("UPDATE orders SET status = 'delivered', delivery_confirmed_by = 'auto', updated_at = now() WHERE id = $1", [id]);
      await addHistory(c, id, 'delivered', null, `Confirmed automatically: no answer from the customer within ${CONFIRM_MINUTES} minutes`);
    });
  }
  return stale.rowCount;
}

async function confirmDelivery(user, orderId) {
  await autoConfirmDeliveries();
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE', [orderId, user.id])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
    if (o.status === 'delivered') return; // already confirmed (maybe automatically): nothing more to do
    if (o.status !== 'awaiting_confirmation') throw new HttpError(409, 'There is nothing to confirm for this order yet.', 'bad_state');
    await c.query("UPDATE orders SET status = 'delivered', delivery_confirmed_by = 'customer', updated_at = now() WHERE id = $1", [o.id]);
    await addHistory(c, o.id, 'delivered', user.id, 'The customer confirmed they received it');
  });
  return getOrder(user, orderId);
}

async function reportDeliveryProblem(user, orderId, kind, note) {
  await autoConfirmDeliveries();
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE', [orderId, user.id])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
    if (o.status !== 'awaiting_confirmation') {
      throw new HttpError(409, o.status === 'delivered' ? 'This order was already marked as received.' : 'There is no delivery to report on this order yet.', 'bad_state');
    }
    const reason = PROBLEMS[kind] + (note ? ': ' + note : '');
    await c.query("UPDATE orders SET status = 'disputed', dispute_reason = $2, updated_at = now() WHERE id = $1", [o.id, reason]);
    await addHistory(c, o.id, 'disputed', user.id, reason);
  });
  return getOrder(user, orderId);
}

async function resolveDelivery(user, orderId, action, note) {
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
    if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
    if (!['disputed', 'awaiting_confirmation'].includes(o.status)) {
      throw new HttpError(409, 'Only an order with an open delivery question can be settled here.', 'bad_state');
    }
    if (action === 'mark_delivered') {
      await c.query("UPDATE orders SET status = 'delivered', delivery_confirmed_by = 'admin', updated_at = now() WHERE id = $1", [o.id]);
      await addHistory(c, o.id, 'delivered', user.id, note || 'The admin marked it as delivered');
    } else {
      const outcome = await applyRefund(c, o, 'delivery_dispute', user.id, note || o.dispute_reason || 'Delivery problem', 100);
      await finishCancel(c, o, user.id, note || 'Refunded in full after a delivery problem', outcome);
    }
  });
  return getOrder(user, orderId);
}

// ---------- following a delivery ----------
// The rider's phone sends its position while a delivery is on the way. Customers and staff read it back.
// The position is deleted as soon as the delivery is no longer on the way.
async function saveRiderLocation(user, orderId, loc) {
  const o = (await query('SELECT id, status, rider_id FROM orders WHERE id = $1', [orderId])).rows[0];
  if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
  if (o.status !== 'out_for_delivery' || o.rider_id !== user.id) {
    throw new HttpError(409, 'You are not out on a delivery for this order.', 'bad_state');
  }
  await query(
    `INSERT INTO rider_locations (order_id, rider_id, lat, lng, accuracy, updated_at) VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (order_id) DO UPDATE SET rider_id = EXCLUDED.rider_id, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
                                          accuracy = EXCLUDED.accuracy, updated_at = now()`,
    [o.id, user.id, loc.lat, loc.lng, loc.accuracy === undefined ? null : loc.accuracy]
  );
}

async function getTracking(user, orderId) {
  const o = await getOrder(user, orderId);   // also checks that this person may see the order
  const r = (await query(
    `SELECT l.lat, l.lng, l.accuracy, extract(epoch FROM now() - l.updated_at)::int AS age, u.full_name, u.phone
       FROM orders x
       LEFT JOIN rider_locations l ON l.order_id = x.id
       LEFT JOIN users u ON u.id = x.rider_id
      WHERE x.id = $1`, [o.id]
  )).rows[0];
  const live = o.status === 'out_for_delivery';
  return {
    status: o.status,
    live,
    courier: !!(o.zone && o.zone.type === 'courier'),
    rider: live && r.full_name ? { name: r.full_name.split(' ')[0], phone: r.phone || null } : null,
    location: live && r.lat !== null ? { lat: r.lat, lng: r.lng, accuracy: r.accuracy, ageSeconds: r.age } : null,
  };
}

// ---------- payment time limit ----------
// Orders not paid within the time limit are cancelled and their portions go back on the menu.
async function expireStalePayments() {
  const stale = await query(
    "SELECT id FROM orders WHERE status = 'pending_payment' AND created_at < now() - make_interval(mins => $1::int)",
    [cfg.paymentWindowMinutes]
  );
  for (const { id } of stale.rows) {
    await tx(async (c) => {
      const o = (await c.query("SELECT * FROM orders WHERE id = $1 AND status = 'pending_payment' FOR UPDATE", [id])).rows[0];
      if (!o) return;
      await c.query("UPDATE orders SET status = 'cancelled', cancel_reason = 'Payment time ran out', updated_at = now() WHERE id = $1", [id]);
      await stock.releaseStock(c, id);
      await addHistory(c, id, 'cancelled', null, 'Payment time ran out');
    });
  }
  return stale.rowCount;
}

module.exports = {
  TRANSITIONS, markPlaced, createOrder, payOrder, getOrder, listMine, kitchenList, riderList,
  cancelByCustomer, rejectByRestaurant, advanceStatus, expireStalePayments,
  confirmDelivery, reportDeliveryProblem, resolveDelivery, autoConfirmDeliveries, CONFIRM_MINUTES,
  saveRiderLocation, getTracking,
};
