-- Resize embedding column from 1536 dims (OpenAI) to 768 dims (nomic-embed-text-v1.5).
-- The column is currently NULL for all rows, so no data conversion is needed.
DROP INDEX IF EXISTS memories_embedding_idx;
ALTER TABLE memories DROP COLUMN IF EXISTS embedding;
ALTER TABLE memories ADD COLUMN embedding vector(768);

CREATE INDEX memories_embedding_idx
  ON memories USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 10);
