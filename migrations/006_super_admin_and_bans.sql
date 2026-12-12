-- Up Migration

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ban_reason TEXT,
  ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_is_banned ON users (is_banned);

ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS amount_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'usd';

CREATE TABLE IF NOT EXISTS payment_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  polar_order_id TEXT NOT NULL UNIQUE,
  polar_subscription_id TEXT,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'usd',
  billing_reason TEXT,
  status TEXT NOT NULL DEFAULT 'paid',
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_orders_user_id ON payment_orders (user_id);
CREATE INDEX IF NOT EXISTS idx_payment_orders_paid_at ON payment_orders (paid_at DESC);

-- Down Migration

DROP INDEX IF EXISTS idx_payment_orders_paid_at;
DROP INDEX IF EXISTS idx_payment_orders_user_id;
DROP TABLE IF EXISTS payment_orders;

ALTER TABLE subscriptions
  DROP COLUMN IF EXISTS currency,
  DROP COLUMN IF EXISTS amount_cents;

DROP INDEX IF EXISTS idx_users_is_banned;
DROP INDEX IF EXISTS idx_users_role;

ALTER TABLE users
  DROP COLUMN IF EXISTS banned_at,
  DROP COLUMN IF EXISTS ban_reason,
  DROP COLUMN IF EXISTS is_banned,
  DROP COLUMN IF EXISTS role;
