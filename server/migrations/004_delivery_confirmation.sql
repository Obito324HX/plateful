-- Delivery confirmation: the rider says "delivered", the customer confirms (or reports a problem).
-- Two new order states, and a few columns to remember who confirmed and why a delivery was disputed.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
           WHERE contype = 'c' AND conrelid IN ('orders'::regclass, 'order_status_history'::regclass)
             AND pg_get_constraintdef(oid) LIKE '%pending_payment%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN (
  'pending_payment','placed','accepted','preparing','ready','out_for_delivery',
  'awaiting_confirmation','delivered','collected','cancelled','failed_delivery','disputed'));

ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_claimed_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_confirmed_by TEXT;   -- customer, auto or admin
ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_reason TEXT;
