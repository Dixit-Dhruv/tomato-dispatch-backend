CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  actor_id uuid PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180)
);

CREATE TABLE IF NOT EXISTS riders (
  actor_id uuid PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  capacity integer NOT NULL CHECK (capacity > 0),
  reserved_slots integer NOT NULL DEFAULT 0 CHECK (reserved_slots >= 0)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(actor_id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'SUCCEEDED')),
  total bigint NOT NULL CHECK (total > 0),
  delivery_latitude double precision NOT NULL CHECK (delivery_latitude BETWEEN -90 AND 90),
  delivery_longitude double precision NOT NULL CHECK (delivery_longitude BETWEEN -180 AND 180),
  assigned_rider_id uuid REFERENCES riders(actor_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS orders_customer_created_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_dispatch_idx ON orders (status, assigned_rider_id)
  WHERE status = 'READY' AND assigned_rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (assigned_rider_id, status)
  WHERE assigned_rider_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text,
  to_status text NOT NULL,
  actor_id uuid REFERENCES actors(id),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS order_events_order_created_idx ON order_events (order_id, created_at);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_id uuid NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  key text NOT NULL,
  request_hash text NOT NULL,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, key)
);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  provider_event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dispatch_attempts (
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders(actor_id),
  attempted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, rider_id)
);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders(actor_id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order_idx ON offers (order_id)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_rider_status_idx ON offers (rider_id, status, expires_at);
