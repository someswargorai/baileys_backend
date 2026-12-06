-- Up Migration

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE knowledge_chunks
  ADD COLUMN IF NOT EXISTS embedding vector(768);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_embedding_hnsw
  ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);

-- Down Migration

DROP INDEX IF EXISTS idx_knowledge_chunks_embedding_hnsw;
ALTER TABLE knowledge_chunks DROP COLUMN IF EXISTS embedding;
