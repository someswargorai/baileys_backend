-- Up Migration

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS gemini_api_key TEXT,
  ADD COLUMN IF NOT EXISTS groq_api_key TEXT;

-- Down Migration

ALTER TABLE users
  DROP COLUMN IF EXISTS groq_api_key,
  DROP COLUMN IF EXISTS gemini_api_key;
