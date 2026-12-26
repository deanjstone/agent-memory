-- context#213: memory type enum v1 -> v2 (classifier rules: docs/CONVENTIONS.md,
-- decided in context#204). New CHECK admits exactly the eight v2 values.
--
-- D1 IS NOT LIVE: the Supabase -> D1 cutover is deferred (argus#367). The CASE
-- mapping below is a placeholder so this migration applies cleanly to any
-- existing D1 data; it is NOT the authoritative re-typing. The cutover copies
-- every row from Supabase with INSERT OR REPLACE, which overwrites whatever
-- type this mapping assigned with the one the data migration chose there.
--
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt: create the
-- new shape, copy, drop, rename. Dropping the old table drops its indexes and
-- the updated_at trigger from 0001, so both are recreated below. memories_fts is
-- a standalone FTS5 table with no triggers binding it to this one (0001), so it
-- is untouched. Columns are 0001's plus content_hash (0002) and applies_to
-- (0003), in the same order.
CREATE TABLE memories_v2 (
  id           TEXT PRIMARY KEY,
  key          TEXT NOT NULL UNIQUE,
  content      TEXT NOT NULL,
  tags         TEXT NOT NULL DEFAULT '[]',
  type         TEXT CHECK (type IN ('fact','preference','pattern','decision','tension','question','methodology','reference')),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT,
  content_hash TEXT,
  applies_to   TEXT
);

INSERT INTO memories_v2 (id, key, content, tags, type, created_at, updated_at, deleted_at, content_hash, applies_to)
SELECT
  id,
  key,
  content,
  tags,
  CASE type
    WHEN 'user' THEN 'fact'
    WHEN 'feedback' THEN 'pattern'
    WHEN 'project' THEN 'decision'
    ELSE type
  END,
  created_at,
  updated_at,
  deleted_at,
  content_hash,
  applies_to
FROM memories;

DROP TABLE memories;

ALTER TABLE memories_v2 RENAME TO memories;

CREATE INDEX idx_memories_key ON memories (key);
CREATE INDEX idx_memories_deleted_at ON memories (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TRIGGER memories_updated_at
AFTER UPDATE ON memories
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE memories SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.id;
END;
