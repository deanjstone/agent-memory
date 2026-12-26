ALTER TABLE memories ADD COLUMN status TEXT;
ALTER TABLE memories ADD COLUMN stale_after TEXT;
ALTER TABLE memories ADD COLUMN superseded_by TEXT;
ALTER TABLE memories ADD COLUMN superseded_at TEXT;
