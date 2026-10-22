-- Plateful: initial schema (PostgreSQL)
-- Single restaurant today, but every main table carries restaurant_id so more
-- restaurants can be added later without redesigning the database.

CREATE TABLE restaurants (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                  TEXT NOT NULL,
  tagline               TEXT,
  phone                 TEXT,
  email                 TEXT,
  address               TEXT,
  logo_url              TEXT,
  currency              TEXT NOT NULL DEFAULT 'ZMW',
  opening_time          TIME NOT NULL DEFAULT '08:00',
  closing_time          TIME NOT NULL DEFAULT '21:00',
  min_delivery_order    NUMERIC(10,2) NOT NULL DEFAULT 60 CHECK (min_delivery_order >= 0),
  slot_minutes          INT NOT NULL DEFAULT 30 CHECK (slot_minutes BETWEEN 5 AND 240),
  max_orders_per_slot   INT NOT NULL DEFAULT 10 CHECK (max_orders_per_slot > 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  restaurant_id BIGINT REFERENCES restaurants(id),
  full_name     TEXT NOT NULL,
  email         TEXT NOT NULL,
  phone         TEXT,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('customer','kitchen','rider','admin')),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE delivery_zones (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  restaurant_id BIGINT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  description   TEXT,
  -- own_rider: restaurant rider, fixed fee. courier: booked on a courier app (e.g. Yango), fee quoted at checkout.
  delivery_type TEXT NOT NULL DEFAULT 'own_rider' CHECK (delivery_type IN ('own_rider','courier')),
  fee           NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  sort_order    INT NOT NULL DEFAULT 0,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE addresses (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       TEXT NOT NULL DEFAULT 'Home',
  line1       TEXT NOT NULL,
  area        TEXT,
  zone_id     BIGINT REFERENCES delivery_zones(id),
  notes       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE categories (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  restaurant_id BIGINT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  sort_order    INT NOT NULL DEFAULT 0,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE menu_items (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  restaurant_id       BIGINT NOT NULL REFERENCES restaurants(id),
  category_id         BIGINT NOT NULL REFERENCES categories(id),
  name                TEXT NOT NULL,
  description         TEXT,
  price               NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  image_url           TEXT,
  is_available        BOOLEAN NOT NULL DEFAULT TRUE,   -- manual on/off switch
  -- Default portions per day. NULL = stock not tracked for this item.
  -- The actual count for each date lives in item_daily_stock.
  daily_portions      INT CHECK (daily_portions IS NULL OR daily_portions >= 0),
  low_stock_threshold INT NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
  prep_minutes        INT NOT NULL DEFAULT 15 CHECK (prep_minutes > 0),
  sort_order          INT NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX menu_items_category_idx ON menu_items (category_id);

-- Stock per item per calendar date (Lusaka time). A row is created the first time
-- an item is ordered for that date, starting from menu_items.daily_portions.
-- Orders for tomorrow reserve tomorrow's portions, not today's.
CREATE TABLE item_daily_stock (
  item_id        BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  stock_date     DATE NOT NULL,
  portions_total INT NOT NULL CHECK (portions_total >= 0),
  portions_left  INT NOT NULL CHECK (portions_left >= 0),   -- DB refuses to go below zero
  PRIMARY KEY (item_id, stock_date),
  CHECK (portions_left <= portions_total)
);

CREATE TABLE item_options (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id     BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  extra_price NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (extra_price >= 0),
  is_active   BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE SEQUENCE order_no_seq START 1001;

CREATE TABLE orders (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_no           TEXT NOT NULL UNIQUE DEFAULT ('PF-' || lpad(nextval('order_no_seq')::text, 6, '0')),
  restaurant_id      BIGINT NOT NULL REFERENCES restaurants(id),
  customer_id        BIGINT NOT NULL REFERENCES users(id),
  order_type         TEXT NOT NULL CHECK (order_type IN ('delivery','pickup')),
  status             TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN (
                       'pending_payment','placed','accepted','preparing','ready',
                       'out_for_delivery','delivered','collected','cancelled','failed_delivery')),
  scheduled_for      TIMESTAMPTZ,                       -- NULL = as soon as possible
  zone_id            BIGINT REFERENCES delivery_zones(id),
  delivery_address   TEXT,                              -- snapshot, so later edits don't change old orders
  delivery_notes     TEXT,
  rider_id           BIGINT REFERENCES users(id),
  subtotal           NUMERIC(10,2) NOT NULL CHECK (subtotal >= 0),
  delivery_fee       NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total              NUMERIC(10,2) NOT NULL CHECK (total >= 0),
  customer_note      TEXT,
  estimated_ready_at TIMESTAMPTZ,
  placed_at          TIMESTAMPTZ,
  cancelled_by       BIGINT REFERENCES users(id),
  cancel_reason      TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (order_type <> 'delivery' OR (zone_id IS NOT NULL AND delivery_address IS NOT NULL))
);
CREATE INDEX orders_status_idx ON orders (status);
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_scheduled_idx ON orders (scheduled_for);

CREATE TABLE order_items (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id     BIGINT NOT NULL REFERENCES menu_items(id),
  item_name   TEXT NOT NULL,                            -- snapshots: price and name at time of order
  unit_price  NUMERIC(10,2) NOT NULL,
  quantity    INT NOT NULL CHECK (quantity > 0 AND quantity <= 50),
  options     JSONB NOT NULL DEFAULT '[]',
  line_total  NUMERIC(10,2) NOT NULL
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE order_status_history (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status      TEXT NOT NULL,
  changed_by  BIGINT REFERENCES users(id),
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_history_order_idx ON order_status_history (order_id, created_at);

CREATE TABLE payments (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id        BIGINT NOT NULL REFERENCES orders(id),
  method          TEXT NOT NULL CHECK (method IN ('mtn','airtel','zamtel','card','cash')),
  amount          NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                    'pending','paid','failed','timed_out','refunded','partially_refunded')),
  provider_ref    TEXT UNIQUE,                          -- simulator reference or Stripe session / payment intent id
  idempotency_key TEXT UNIQUE,                          -- blocks duplicate payment attempts
  msisdn          TEXT,                                 -- mobile money number (masked on display)
  failure_reason  TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at         TIMESTAMPTZ
);
-- At most one successful payment per order.
CREATE UNIQUE INDEX payments_one_paid_per_order ON payments (order_id) WHERE status IN ('paid','partially_refunded','refunded');

CREATE TABLE refund_rules (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  restaurant_id  BIGINT NOT NULL REFERENCES restaurants(id),
  stage          TEXT NOT NULL,
  label          TEXT NOT NULL,
  refund_percent INT NOT NULL CHECK (refund_percent BETWEEN 0 AND 100),
  UNIQUE (restaurant_id, stage)
);

CREATE TABLE refunds (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id    BIGINT NOT NULL REFERENCES payments(id),
  order_id      BIGINT NOT NULL REFERENCES orders(id),
  stage         TEXT NOT NULL,
  refund_amount NUMERIC(10,2) NOT NULL CHECK (refund_amount >= 0),
  held_amount   NUMERIC(10,2) NOT NULL CHECK (held_amount >= 0),
  reason        TEXT,
  created_by    BIGINT REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE stock_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id     BIGINT NOT NULL REFERENCES menu_items(id),
  stock_date  DATE,
  change      INT NOT NULL,
  reason      TEXT NOT NULL,                            -- order, cancel, manual
  order_id    BIGINT REFERENCES orders(id),
  created_by  BIGINT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT REFERENCES users(id),
  action      TEXT NOT NULL,
  entity      TEXT,
  entity_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}',
  ip          TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
