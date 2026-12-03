-- The rider's latest position for a delivery that is on the way. One row per order, replaced every few seconds,
-- and deleted when the delivery ends.
CREATE TABLE IF NOT EXISTS rider_locations (
  order_id   BIGINT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  rider_id   BIGINT NOT NULL REFERENCES users(id),
  lat        DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  accuracy   REAL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
