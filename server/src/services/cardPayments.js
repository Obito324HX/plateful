// Card payment flow: start a Stripe Checkout session, then confirm it when the customer comes back
// (and again from Stripe's webhook, which is the safety net if the customer closes the tab).
const cfg = require('../config');
const { query, tx } = require('../db');
const { HttpError } = require('../errors');
const stripe = require('./stripe');
const orders = require('./orders');

async function start(user, orderId) {
  if (!stripe.enabled()) throw new HttpError(501, 'Card payments are not switched on yet.', 'card_unavailable');
  const o = (await query('SELECT * FROM orders WHERE id = $1 AND customer_id = $2', [orderId, user.id])).rows[0];
  if (!o) throw new HttpError(404, 'Order not found.', 'not_found');
  if (o.status !== 'pending_payment') throw new HttpError(409, 'This order is not waiting for payment.', 'not_pending');
  if (Date.now() - o.created_at.getTime() > cfg.paymentWindowMinutes * 60000) {
    throw new HttpError(409, 'The payment time has run out. Please place the order again.', 'expired');
  }
  const session = await stripe.createCheckoutSession({ orderId: o.id, orderNo: o.order_no, amount: o.total });
  await tx(async (c) => {
    const cur = (await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [o.id])).rows[0];
    if (cur.status !== 'pending_payment') throw new HttpError(409, 'This order is not waiting for payment.', 'not_pending');
    await c.query("UPDATE payments SET status = 'failed', failure_reason = 'Replaced by a new card attempt' WHERE order_id = $1 AND method = 'card' AND status = 'pending'", [o.id]);
    await c.query("INSERT INTO payments (order_id, method, amount, status, provider_ref) VALUES ($1,'card',$2,'pending',$3)", [o.id, o.total, session.id]);
  });
  return { url: session.url };
}

// Asks Stripe whether the session was paid and, if so, places the order. Safe to call many times.
async function settle(sessionId) {
  const pay = (await query("SELECT * FROM payments WHERE provider_ref = $1 AND method = 'card'", [sessionId])).rows[0];
  if (!pay) return null;
  if (pay.status !== 'pending') return pay.order_id;

  const session = await stripe.retrieveSession(sessionId);
  if (session.payment_status !== 'paid') return pay.order_id;
  const intent = session.payment_intent && typeof session.payment_intent === 'object' ? session.payment_intent.id : session.payment_intent;

  let tooLate = false;
  await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [pay.order_id])).rows[0];
    const p = (await c.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [pay.id])).rows[0];
    if (p.status !== 'pending') return;
    if (o.status === 'pending_payment') {
      await c.query("UPDATE payments SET status = 'paid', paid_at = now(), provider_payment_ref = $2 WHERE id = $1", [p.id, intent]);
      await orders.markPlaced(c, o, o.customer_id, 'Paid by card');
    } else {
      // The customer paid after the payment time ran out and the order was cancelled: give the money back.
      tooLate = true;
      await c.query('UPDATE payments SET provider_payment_ref = $2 WHERE id = $1', [p.id, intent]);
    }
  });
  if (tooLate) {
    await stripe.refund({ paymentIntent: intent, amount: pay.amount });
    await query("UPDATE payments SET status = 'refunded', failure_reason = 'Paid after the order had expired. Refunded in full.' WHERE id = $1", [pay.id]);
  }
  return pay.order_id;
}

// Called when the customer returns from Stripe's page.
async function confirm(user, orderId) {
  const order = await orders.getOrder(user, orderId);
  const pay = (await query("SELECT provider_ref FROM payments WHERE order_id = $1 AND method = 'card' AND status = 'pending' ORDER BY id DESC LIMIT 1", [orderId])).rows[0];
  if (pay && stripe.enabled()) await settle(pay.provider_ref);
  return pay ? orders.getOrder(user, orderId) : order;
}

module.exports = { start, settle, confirm };
