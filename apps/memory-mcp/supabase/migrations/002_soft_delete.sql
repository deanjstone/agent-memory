-- Add soft delete support so deletions can be replicated during bidirectional sync.
-- Records with deleted_at set are excluded from all queries; hard deletes are no longer used.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

CREATE INDEX IF NOT EXISTS memories_deleted_at_idx ON memories (deleted_at)
  WHERE deleted_at IS NOT NULL;
