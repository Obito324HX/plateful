-- Card payments through Stripe: remember the Stripe payment id, needed to refund the card later.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_payment_ref TEXT;
