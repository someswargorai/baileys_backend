-- Up Migration

CREATE TABLE IF NOT EXISTS baileys_auth_state (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  key_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, category, key_id)
);

CREATE INDEX IF NOT EXISTS idx_baileys_auth_state_user_cat
  ON baileys_auth_state (user_id, category);

-- Down Migration

DROP INDEX IF EXISTS idx_baileys_auth_state_user_cat;
DROP TABLE IF EXISTS baileys_auth_state;
