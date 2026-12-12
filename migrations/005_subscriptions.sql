-- Up Migration

CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  polar_customer_id TEXT,
  polar_subscription_id TEXT UNIQUE,
  polar_product_id TEXT,
  plan TEXT NOT NULL DEFAULT 'starter',
  billing_interval TEXT,
  status TEXT NOT NULL DEFAULT 'trialing',
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  canceled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id
  ON subscriptions (user_id);

CREATE INDEX IF NOT EXISTS idx_subscriptions_polar_customer_id
  ON subscriptions (polar_customer_id);

CREATE INDEX IF NOT EXISTS idx_subscriptions_polar_subscription_id
  ON subscriptions (polar_subscription_id);

CREATE INDEX IF NOT EXISTS idx_subscriptions_status
  ON subscriptions (status);

-- Backfill starter trial records for any existing users
INSERT INTO subscriptions (user_id, plan, status, current_period_start, current_period_end)
SELECT
  id,
  'starter',
  'trialing',
  created_at,
  created_at + INTERVAL '7 days'
FROM users
ON CONFLICT (user_id) DO NOTHING;

-- Down Migration

DROP INDEX IF EXISTS idx_subscriptions_status;
DROP INDEX IF EXISTS idx_subscriptions_polar_subscription_id;
DROP INDEX IF EXISTS idx_subscriptions_polar_customer_id;
DROP INDEX IF EXISTS idx_subscriptions_user_id;
DROP TABLE IF EXISTS subscriptions;
