-- RPC function for semantic (vector cosine similarity) memory search.
-- Called from searchMemories() when a query embedding is available.
CREATE OR REPLACE FUNCTION search_memories_semantic(
  query_embedding vector(768),
  match_count     int DEFAULT 10
)
RETURNS TABLE (
  id         uuid,
  key        text,
  content    text,
  tags       text[],
  created_at timestamptz,
  updated_at timestamptz,
  similarity float
)
LANGUAGE sql STABLE
AS $$
  SELECT
    id,
    key,
    content,
    tags,
    created_at,
    updated_at,
    1 - (embedding <=> query_embedding) AS similarity
  FROM memories
  WHERE deleted_at IS NULL
    AND embedding IS NOT NULL
  ORDER BY embedding <=> query_embedding
  LIMIT match_count;
$$;
