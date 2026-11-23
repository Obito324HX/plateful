// Card payments through Stripe Checkout (Stripe's own hosted payment page), in TEST mode.
// Nice Foods never sees or stores card numbers: the customer types them on Stripe's page.
// This file talks to Stripe's API directly, so no extra package is needed.
const crypto = require('crypto');
const { HttpError } = require('../errors');

const API = 'https://api.stripe.com/v1';

// Settings are read when used, so they follow whatever is in .env.
const settings = () => ({
  key: process.env.STRIPE_SECRET_KEY || '',
  currency: (process.env.STRIPE_CURRENCY || 'usd').toLowerCase(),
  zmwPerUnit: Number(process.env.STRIPE_ZMW_PER_UNIT) || 25, // demo exchange rate: kwacha per 1 unit of the Stripe currency
  appUrl: (process.env.APP_URL || 'http://localhost:4000').replace(/\/$/, ''),
});

// On only when a key is set. A live key is refused unless STRIPE_ALLOW_LIVE=true, so a test project never charges real money.
function enabled() {
  const { key } = settings();
  if (key.startsWith('sk_test_')) return true;
  return key.startsWith('sk_live_') && process.env.STRIPE_ALLOW_LIVE === 'true';
}

// Kwacha to the smallest unit of the Stripe currency (cents), rounded to the nearest cent.
function toMinor(amountZmw) {
  return Math.round((Number(amountZmw) * 100) / settings().zmwPerUnit);
}

function form(obj, prefix = '') {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') parts.push(...form(v, key));
    else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return parts;
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${settings().key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: method === 'GET' ? undefined : form(body || {}).join('&'),
    });
  } catch (e) {
    throw new HttpError(502, 'Could not reach the card payment service. Please try again.', 'stripe_unreachable');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Stripe error:', data.error && data.error.message);
    throw new HttpError(502, 'The card payment service refused the request. Please try again.', 'stripe_error');
  }
  return data;
}

async function createCheckoutSession({ orderId, orderNo, amount }) {
  const minor = toMinor(amount);
  if (minor < 50) throw new HttpError(400, 'This order is too small to pay by card. Please use mobile money.', 'card_too_small');
  const { currency, appUrl } = settings();
  const s = await call('POST', '/checkout/sessions', {
    mode: 'payment',
    line_items: { 0: { quantity: 1, price_data: { currency, unit_amount: minor, product_data: { name: `Nice Foods order ${orderNo}` } } } },
    client_reference_id: String(orderId),
    metadata: { order_id: String(orderId) },
    success_url: `${appUrl}/#/card-return/${orderId}`,
    cancel_url: `${appUrl}/#/pay/${orderId}`,
  });
  return { id: s.id, url: s.url };
}

async function retrieveSession(id) {
  return call('GET', `/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`);
}

async function refund({ paymentIntent, amount }) {
  if (!paymentIntent) throw new HttpError(502, 'This card payment cannot be refunded automatically.', 'refund_failed');
  const r = await call('POST', '/refunds', { payment_intent: paymentIntent, amount: toMinor(amount) });
  return { status: 'refunded', refundRef: r.id, amount };
}

// Checks that a webhook really came from Stripe: it signs the body with a secret only you and Stripe know.
function verifyWebhook(rawBody, header, secret, toleranceSeconds = 300, nowMs = Date.now()) {
  if (!rawBody || !header || !secret) return false;
  const parts = String(header).split(',').map((p) => p.split('='));
  const t = (parts.find((p) => p[0] === 't') || [])[1];
  const sigs = parts.filter((p) => p[0] === 'v1').map((p) => p[1]);
  if (!t || !sigs.length || Math.abs(nowMs / 1000 - Number(t)) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

module.exports = { enabled, settings, toMinor, createCheckoutSession, retrieveSession, refund, verifyWebhook };
