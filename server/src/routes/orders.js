const express = require('express');
const { z } = require('zod');
const { parse, getRestaurant } = require('../util');
const { requireRole } = require('../middleware/auth');
const { HttpError } = require('../errors');
const svc = require('../services/orders');
const cardPayments = require('../services/cardPayments');

const router = express.Router();

function idOf(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid order id.', 'bad_id');
  return id;
}

const id = z.number({ message: 'Must be a number' }).int().positive();
const text = (max) => z.string().trim().max(max, 'Too long');

const createSchema = z.object({
  order_type: z.enum(['delivery', 'pickup'], { message: 'Order type must be delivery or pickup' }),
  items: z.array(z.object({
    item_id: id,
    quantity: z.number({ message: 'Quantity must be a number' }).int().min(1, 'Quantity must be at least 1').max(20, 'Quantity is too high'),
    option_ids: z.array(id).max(10).default([]),
  })).min(1, 'Your cart is empty').max(30, 'Too many items in one order'),
  zone_id: id.optional(),
  delivery_address: text(300).optional(),
  delivery_notes: text(300).optional(),
  customer_note: text(300).optional(),
  scheduled_for: z.string().refine((v) => /(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)), 'Time must include a timezone, like 2026-10-23T12:00:00+02:00').optional(),
});

const paySchema = z.object({
  method: z.enum(['mtn', 'airtel', 'zamtel', 'card', 'cash'], { message: 'Choose a payment method' }),
  msisdn: text(20).optional(),
  idempotency_key: text(100).optional(),
});

const reasonSchema = z.object({ reason: text(200).optional() });
const rejectSchema = z.object({ reason: z.string({ message: 'Give a reason' }).trim().min(3, 'Give a reason').max(200) });
const statusSchema = z.object({
  status: z.enum(['accepted', 'preparing', 'ready', 'collected', 'out_for_delivery', 'delivered', 'failed_delivery'], { message: 'Unknown status' }),
  note: text(200).optional(),
});

// ----- customer -----
router.post('/orders', requireRole('customer'), async (req, res) => {
  const d = parse(createSchema, req.body, res);
  if (!d) return;
  const restaurant = await getRestaurant();
  if (!restaurant) throw new HttpError(503, 'The restaurant is not set up yet.', 'no_restaurant');
  res.status(201).json({ order: await svc.createOrder(req.user, restaurant, d) });
});

router.get('/orders', requireRole('customer'), async (req, res) => {
  res.json({ orders: await svc.listMine(req.user) });
});

router.get('/orders/:id', requireRole('customer', 'kitchen', 'rider', 'admin'), async (req, res) => {
  res.json({ order: await svc.getOrder(req.user, idOf(req)) });
});

router.post('/orders/:id/pay', requireRole('customer'), async (req, res) => {
  const d = parse(paySchema, req.body, res);
  if (!d) return;
  if (d.method === 'card') {
    const { url } = await cardPayments.start(req.user, idOf(req)); // the customer pays on Stripe's page
    return res.json({ redirectUrl: url });
  }
  const key = d.idempotency_key || req.get('Idempotency-Key') || null;
  const { order, payment } = await svc.payOrder(req.user, idOf(req), { ...d, idempotency_key: key });
  if (payment.status === 'failed' || payment.status === 'timed_out') {
    return res.status(402).json({ error: payment.failure_reason || 'The payment was not completed.', order });
  }
  res.json({ order });
});

router.post('/orders/:id/card/confirm', requireRole('customer'), async (req, res) => {
  res.json({ order: await cardPayments.confirm(req.user, idOf(req)) });
});

router.post('/orders/:id/cancel', requireRole('customer'), async (req, res) => {
  const d = parse(reasonSchema, req.body, res);
  if (!d) return;
  res.json({ order: await svc.cancelByCustomer(req.user, idOf(req), d.reason) });
});

// ----- kitchen, riders and admin -----
router.post('/orders/:id/status', requireRole('kitchen', 'rider', 'admin'), async (req, res) => {
  const d = parse(statusSchema, req.body, res);
  if (!d) return;
  res.json({ order: await svc.advanceStatus(req.user, idOf(req), d.status, d.note) });
});

router.post('/orders/:id/reject', requireRole('kitchen', 'admin'), async (req, res) => {
  const d = parse(rejectSchema, req.body, res);
  if (!d) return;
  res.json({ order: await svc.rejectByRestaurant(req.user, idOf(req), d.reason) });
});

const problemSchema = z.object({
  problem: z.enum(['not_received', 'wrong_order'], { message: 'Choose what went wrong' }),
  note: text(180).optional(),
});
const resolveSchema = z.object({
  action: z.enum(['mark_delivered', 'refund'], { message: 'Choose mark_delivered or refund' }),
  note: text(200).optional(),
});

// ----- the customer confirms a delivery, or reports a problem; the admin settles problems -----
router.post('/orders/:id/confirm-delivery', requireRole('customer'), async (req, res) => {
  res.json({ order: await svc.confirmDelivery(req.user, idOf(req)) });
});

router.post('/orders/:id/report-problem', requireRole('customer'), async (req, res) => {
  const d = parse(problemSchema, req.body, res);
  if (!d) return;
  res.json({ order: await svc.reportDeliveryProblem(req.user, idOf(req), d.problem, d.note) });
});

router.post('/orders/:id/resolve', requireRole('admin'), async (req, res) => {
  const d = parse(resolveSchema, req.body, res);
  if (!d) return;
  res.json({ order: await svc.resolveDelivery(req.user, idOf(req), d.action, d.note) });
});

const locationSchema = z.object({
  lat: z.number({ message: 'Latitude must be a number' }).min(-90).max(90),
  lng: z.number({ message: 'Longitude must be a number' }).min(-180).max(180),
  accuracy: z.number().min(0).max(100000).optional(),
});

// ----- following a delivery -----
router.post('/orders/:id/location', requireRole('rider'), async (req, res) => {
  const d = parse(locationSchema, req.body, res);
  if (!d) return;
  await svc.saveRiderLocation(req.user, idOf(req), d);
  res.json({ ok: true });
});

router.get('/orders/:id/tracking', requireRole('customer', 'kitchen', 'rider', 'admin'), async (req, res) => {
  res.json(await svc.getTracking(req.user, idOf(req)));
});

router.get('/kitchen/orders', requireRole('kitchen', 'admin'), async (req, res) => {
  const view = req.query.view === 'scheduled' ? 'scheduled' : 'active';
  res.json({ view, orders: await svc.kitchenList(view) });
});

router.get('/rider/orders', requireRole('rider', 'admin'), async (req, res) => {
  res.json({ orders: await svc.riderList(req.user) });
});

module.exports = router;
