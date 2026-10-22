-- Courier zones use a flat fee (the admin can change it). Earlier seed data had 0.
UPDATE delivery_zones SET fee = 80 WHERE delivery_type = 'courier' AND fee = 0;
