-- Up Migration

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);

DELETE FROM knowledge_chunks;
DELETE FROM knowledge_sources;
DELETE FROM chat_logs;

ALTER TABLE knowledge_sources
  ADD COLUMN user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_user_id
  ON knowledge_sources (user_id, created_at DESC);

ALTER TABLE knowledge_chunks
  ADD COLUMN user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_user_id
  ON knowledge_chunks (user_id);

ALTER TABLE chat_logs
  ADD COLUMN user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_chat_logs_user_sender_created
  ON chat_logs (user_id, sender_jid, created_at DESC);

DROP TABLE IF EXISTS bot_settings;

CREATE TABLE bot_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  bot_name TEXT NOT NULL DEFAULT 'WhatsApp AI Assistant',
  system_prompt TEXT NOT NULL DEFAULT 'You are a helpful, concise WhatsApp assistant. Answer questions based on the provided knowledge base whenever relevant. If the answer is not covered in the knowledge base, respond honestly and politely without inventing facts.',
  auto_reply_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Down Migration

DROP TABLE IF EXISTS bot_settings;

CREATE TABLE bot_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  bot_name TEXT NOT NULL DEFAULT 'WhatsApp AI Assistant',
  system_prompt TEXT NOT NULL DEFAULT 'You are a helpful, concise WhatsApp assistant. Answer questions based on the provided knowledge base whenever relevant. If the answer is not covered in the knowledge base, respond honestly and politely without inventing facts.',
  auto_reply_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO bot_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

DROP INDEX IF EXISTS idx_chat_logs_user_sender_created;
ALTER TABLE chat_logs DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_knowledge_chunks_user_id;
ALTER TABLE knowledge_chunks DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_knowledge_sources_user_id;
ALTER TABLE knowledge_sources DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_users_email;
DROP TABLE IF EXISTS users;
