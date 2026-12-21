-- Idempotent PostgreSQL constraints and partial unique indexes for Tomato Live

ALTER TABLE riders
  DROP CONSTRAINT IF EXISTS chk_riders_capacity_bounds;

ALTER TABLE riders
  ADD CONSTRAINT chk_riders_capacity_bounds
  CHECK (active_orders_count >= 0 AND active_orders_count <= capacity);

CREATE UNIQUE INDEX IF NOT EXISTS uq_one_accepted_offer_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'ACCEPTED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_one_pending_offer_per_order_rider
  ON dispatch_offers (order_id, rider_id)
  WHERE status = 'PENDING';
