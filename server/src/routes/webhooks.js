// Messages sent to us by Stripe. We trust one only after checking its signature.
const express = require('express');
const stripe = require('../services/stripe');
const cardPayments = require('../services/cardPayments');

const router = express.Router();

router.post('/webhooks/stripe', async (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !req.rawBody) return res.status(503).json({ error: 'Webhook is not set up.' });
  if (!stripe.verifyWebhook(req.rawBody.toString('utf8'), req.get('stripe-signature') || '', secret)) {
    return res.status(400).json({ error: 'Bad signature.' });
  }
  const ev = req.body;
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(ev.type)) {
    await cardPayments.settle(ev.data.object.id);
  }
  res.json({ received: true });
});

module.exports = router;
