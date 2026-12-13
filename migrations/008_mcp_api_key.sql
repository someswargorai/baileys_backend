-- Up Migration

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS mcp_api_key TEXT UNIQUE;

UPDATE users
SET mcp_api_key = 'ab_mcp_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
WHERE mcp_api_key IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_mcp_api_key ON users (mcp_api_key);

-- Down Migration

DROP INDEX IF EXISTS idx_users_mcp_api_key;
ALTER TABLE users DROP COLUMN IF EXISTS mcp_api_key;
