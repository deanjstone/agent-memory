ALTER TABLE memories ADD COLUMN status text;
ALTER TABLE memories ADD COLUMN stale_after text;
ALTER TABLE memories ADD COLUMN superseded_by text;
ALTER TABLE memories ADD COLUMN superseded_at text;
