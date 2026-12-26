-- ADR-006 — see migrations/0002_content_hash.sql for the reasoning. Kept in
-- step with the D1 schema so the stdio (Supabase) and Worker (D1) backends
-- present the same row shape to the reconciler.
alter table memories add column if not exists content_hash text;
