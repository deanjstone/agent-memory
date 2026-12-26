-- context#213: memory type enum v1 -> v2 (classifier rules: docs/CONVENTIONS.md,
-- decided in context#204). Step 1 of 2 — additive only.
--
-- Adds the seven new v2 values; `reference` already exists and is kept. After
-- this runs the enum temporarily holds both vocabularies, which is what lets
-- the data migration re-type every row in place. The application code already
-- rejects the v1 values (user/feedback/project); only the store still admits
-- them, and 010 removes them.
--
-- ADD VALUE cannot be used in the same transaction that adds it, so this file
-- deliberately does nothing else.
alter type memory_type add value if not exists 'fact';
alter type memory_type add value if not exists 'preference';
alter type memory_type add value if not exists 'pattern';
alter type memory_type add value if not exists 'decision';
alter type memory_type add value if not exists 'tension';
alter type memory_type add value if not exists 'question';
alter type memory_type add value if not exists 'methodology';
alter type memory_type add value if not exists 'reference';
