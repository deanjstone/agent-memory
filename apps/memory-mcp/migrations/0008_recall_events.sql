-- memory-mcp#20: the recall log. One row each time a memory is surfaced to a session:
-- a memory_recall, a memory_search hit, a memory_list entry, or a hook that injects it.
-- The memory viewer reads it back as "recalled in" for each memory, and the surfacing
-- audit reads it to see which memories reach a session at all.
--
-- It lives in the store, not the vault, so it adds no git writer. `memory_key` is the
-- memory's key (the id the graph and the viewer use), with no foreign key: an event
-- outlives a forgotten or renamed memory. `occurred_at` is stamped by the Worker when the
-- event is logged. Rows older than RECALL_EVENT_RETENTION_DAYS are deleted whenever a new
-- batch is logged (services/d1.ts logRecallEvents).
CREATE TABLE IF NOT EXISTS recall_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('recall', 'search_hit', 'list', 'session_start_injection', 'first_prompt_list')),
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS recall_events_memory_idx ON recall_events (memory_key, occurred_at);
CREATE INDEX IF NOT EXISTS recall_events_session_idx ON recall_events (session_id, occurred_at);
CREATE INDEX IF NOT EXISTS recall_events_occurred_idx ON recall_events (occurred_at);
