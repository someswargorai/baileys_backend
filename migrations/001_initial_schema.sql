-- Up Migration

CREATE TABLE IF NOT EXISTS knowledge_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('pdf', 'text')),
  file_name TEXT,
  raw_content TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source_id
  ON knowledge_chunks (source_id);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_search
  ON knowledge_chunks USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS bot_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  bot_name TEXT NOT NULL DEFAULT 'WhatsApp AI Assistant',
  system_prompt TEXT NOT NULL DEFAULT 'You are a helpful, concise WhatsApp assistant. Answer questions based on the provided knowledge base whenever relevant. If the answer is not covered in the knowledge base, respond honestly and politely without inventing facts.',
  auto_reply_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO bot_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS chat_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_jid TEXT NOT NULL,
  user_message TEXT NOT NULL,
  ai_reply TEXT NOT NULL,
  matched_source_titles TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_logs_sender_created
  ON chat_logs (sender_jid, created_at DESC);

-- Down Migration

DROP INDEX IF EXISTS idx_chat_logs_sender_created;
DROP TABLE IF EXISTS chat_logs;
DROP TABLE IF EXISTS bot_settings;
DROP INDEX IF EXISTS idx_knowledge_chunks_search;
DROP INDEX IF EXISTS idx_knowledge_chunks_source_id;
DROP TABLE IF EXISTS knowledge_chunks;
DROP TABLE IF EXISTS knowledge_sources;
