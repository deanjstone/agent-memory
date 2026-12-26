-- id: SQLite has no gen_random_uuid(); generate via crypto.randomUUID() in the Worker
-- and bind it on INSERT. TEXT PRIMARY KEY (not INTEGER) so the app-assigned uuid is
-- also the Vectorize vector ID — one join key across both stores.
CREATE TABLE memories (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,
  content     TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',   -- JSON array, e.g. '["project","argus"]'
  type        TEXT CHECK (type IN ('user','feedback','project','reference')),
  created_at  TEXT NOT NULL,                -- ISO 8601, app-set (no now() in SQLite DML)
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT
);

CREATE INDEX idx_memories_key ON memories (key);
CREATE INDEX idx_memories_deleted_at ON memories (deleted_at) WHERE deleted_at IS NOT NULL;

-- Standalone FTS5 table (not external-content — memories.id is a TEXT uuid, not an
-- INTEGER rowid, so external-content's content_rowid mapping doesn't apply cleanly).
-- `id` stored UNINDEXED purely as the join key back to memories; app code keeps it in
-- sync explicitly — no generated-column equivalent exists in SQLite.
CREATE VIRTUAL TABLE memories_fts USING fts5(id UNINDEXED, key, content, tags);

-- "Only bump updated_at if caller didn't set it explicitly" (matches the source
-- Postgres schema's smart trigger — needed so sync upserts preserving source
-- timestamps don't ping-pong). BEFORE triggers can't assign NEW columns directly in
-- SQLite, so this fires AFTER and re-UPDATEs; the WHEN guard means the resulting
-- internal UPDATE's OLD/NEW no longer match, so it does not re-fire.
CREATE TRIGGER memories_updated_at
AFTER UPDATE ON memories
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE memories SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.id;
END;
