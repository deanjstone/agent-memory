export const MAX_CONTENT_LENGTH = 10_000;
// A memory update's reason (context#214) — one sentence, not a second body.
export const MAX_UPDATE_REASON_CHARS = 300;
export const MAX_KEY_LENGTH = 200;
export const MAX_TAG_LENGTH = 50;
export const MAX_TAGS_PER_MEMORY = 20;
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
// memory-mcp#114. Most links out and most links in that memory_search returns per hit.
export const MAX_SEARCH_NEIGHBOURS = 5;
export const SNAPSHOT_HEADER = `# Claude Memory Snapshot\n\n> Auto-generated. Do not edit manually — use the memory MCP tools.\n\n`;
export const SNAPSHOT_MAX_BYTES = 2_000_000;

// Scope tagging (argus#268). `applies_to` names where a memory is relevant:
// either a repo, or one of the broad domains below. The domain list is an
// explicit allowlist rather than a pattern because a consumer has to be able to
// tell a domain from a repo — the SessionStart signal matches the open repo's
// name against one and the machine/environment against the other, and cannot
// do that if both are just "some string". Adding a domain means adding it here.
export const APPLIES_TO_BROAD_DOMAINS = ["all-repos", "wsl2", "windows", "homelab"] as const;

// Same-topic candidates for a new preference (memory-mcp#8). A new `preference`
// is refused until the writer says what it replaces, but only when an existing
// preference plausibly covers the same ground. A candidate is a stored
// preference that (a) shares a topic slug with the new one (the fallback topic
// does not count: it means "unfiled", not "same subject"), or (b) is a semantic
// hit at PREFERENCE_SEMANTIC_MATCH, or at the lower
// PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE when the two also share an `applies_to`
// scope. A shared scope alone is never enough: "all-repos" is on most of them.
// Similarity is cosine, as the vector paths return it; a search that falls back
// to full-text carries none, so it contributes nothing and topics decide alone.
export const PREFERENCE_SEMANTIC_MATCH = 0.8;
export const PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE = 0.65;
// How much of the new body is embedded to find a semantic match, and how many
// hits are read. Other types share the index, so the window is wider than the
// handful of preferences it needs.
export const PREFERENCE_SEMANTIC_QUERY_CHARS = 500;
export const PREFERENCE_SEMANTIC_LIMIT = 20;
// Names one write may list in `replaces`.
export const MAX_REPLACES = 10;

export const MAX_APPLIES_TO_SCOPE_LENGTH = 64;
export const MAX_APPLIES_TO_SCOPES = 10;

// Session transcript indexing (stdio-only — local filesystem access)
export const SESSION_TAG = "session";
export const SESSION_STATE_FILE = ".claude/mcp-memory/session-index-state.json";
export const SESSION_EXCERPT_MAX_CHARS = MAX_CONTENT_LENGTH - 500; // leave room for the header
export const DEFAULT_SESSION_INDEX_LIMIT = 50;
export const MAX_SESSION_INDEX_LIMIT = 200;

// cairn disk mirror (stdio-only — see docs/decisions/adr-002-mcp-dual-write-path.md).
// The memory subdirectory itself is CAIRN_MEMORY_SUBDIR in utils/vaultPaths.ts,
// which also owns CAIRN_INDEX_FILE. Not re-exported here: this module is
// imported by the Worker, and vaultPaths imports node:os (argus#708).
// How long a vault writer waits for the kb git lock (context#209, see
// services/vaultLock.ts) before giving up. memory_remember/memory_forget are
// interactive — someone is waiting on the answer — so they wait briefly and
// then fail loudly naming the lockfile. The reconciler is a timer with nobody
// waiting, so it waits as long as the shell writers do (filing-agent-run.sh,
// memory-consolidation-run.sh: `flock --wait 300`).
//
// 90, not 30, since memory-mcp#5: the vault's own lint-only check (about 15s) runs inside
// the lock before each push, twice when it is repaired, so a second writer has
// to outwait one.
//
// memory-mcp#23: 90 s of waiting plus the write itself is longer than the 120 s the
// caller gives a tool call, so a memory_remember behind a slow holder went silent.
// A write now has MIRROR_DEADLINE_SECONDS in all and may spend at most
// MIRROR_LOCK_SHARE of it waiting for the lock, which leaves the rest to write.
// Each of the two holds (memory-mcp#148) is bounded that way separately, so the
// second one is cut to what is left of the deadline by the time the write is
// published. The store call before the mirror has STORE_CALL_TIMEOUT_MS of its own,
// so the two together stay under the caller's 120 s.
export const MIRROR_LOCK_WAIT_SECONDS = 90;
export const MIRROR_DEADLINE_SECONDS = 85;
export const MIRROR_LOCK_SHARE = 0.65;
export const STORE_CALL_TIMEOUT_MS = 25_000;
export const BULK_STORE_CALL_TIMEOUT_MS = 300_000;
export const RECONCILE_LOCK_WAIT_SECONDS = 300;
export const MIRROR_DESCRIPTION_MAX_CHARS = 150;

// The vault lint's `size-cap` for a page in MEMORY/ (context#313), counted in
// bytes of the whole file, frontmatter included. A flat-layout mirror write
// that would exceed it lands a summary instead and archives the full page under
// CAIRN_ARCHIVE_MEMORY_SUBDIR (context#360, the shape context#358 gave the
// pages that were already over).
export const CAIRN_MEMORY_MAX_BYTES = 5120;
export const CAIRN_ARCHIVE_MEMORY_SUBDIR = "ARCHIVE/memory";

// Topics (context#316, ADR-009; closed list in memory-mcp#117 / context#522).
// A memory's membership lives in its own `topics:` frontmatter as lowercase
// hyphenated slugs. Syntax is checked here; on stdio, `memory_remember` also
// checks membership against the cairn vault's `docs/memory-topic-list.md`.
export const TOPIC_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_TOPIC_SLUG_LENGTH = 64;
export const MAX_TOPICS_PER_MEMORY = 5;
// What a writer with no topic input of its own gets: the store→files
// reconciler (the store has no topics column) and a memory_remember that omits
// the argument. The vault lint requires one topic per memory, and every topic must
// be on the closed list (docs/memory-topic-list.md): `unsorted` is not, so it failed
// the lint on every held commit (memory-mcp#153). `argus` is the owner's choice.
export const CAIRN_FALLBACK_TOPIC = "argus";

// One-time/incremental bulk import of cairn's existing disk content into Supabase
// (stdio-only — see mcp-memory#47). Reuses the mtime/size-tracking pattern from
// SESSION_STATE_FILE / sessionIndex.ts.
export const CAIRN_IMPORT_STATE_FILE = ".claude/mcp-memory/context-import-state.json";
export const DEFAULT_CAIRN_IMPORT_LIMIT = 50;
export const MAX_CAIRN_IMPORT_LIMIT = 500;

// Store→files reconciler (stdio/WSL2-only — see docs/decisions/adr-005-reconciler-mirrors-non-stdio-writes.md).
// Symmetric counterpart to the files→store sync: it mirrors rows written by
// clients that have no filesystem (the CF Worker, and through it apps/vault-agent).
// The eight memory types (v2, context#204/#213), as a runtime list — the single
// source every tool schema, importer and the reindex validate against. The
// MemoryType union in src/types.ts is derived from it.
export const MEMORY_TYPE_VALUES = [
  "fact",
  "preference",
  "pattern",
  "decision",
  "tension",
  "question",
  "methodology",
  "reference",
] as const;

export const MEMORY_STATUS_VALUES = ["draft", "stable", "deprecated", "stale", "superseded"] as const;

// The v1 types (context#213 retired them). This list exists SOLELY so the
// mirror can strip a pre-v2 type prefix from a legacy key (`feedback_foo` ->
// `pattern_foo.md`) and so migrations can map old rows. It must never be
// accepted as a memory type anywhere — every entry point validates against
// MEMORY_TYPE_VALUES above, which does not contain these.
export const LEGACY_MEMORY_TYPE_VALUES = ["user", "feedback", "project", "reference"] as const;

// Durable last-run marker. Resolved against the VAULT, not the home directory,
// and committed with the run that writes it (ADR-006). Two things need it:
// the reconciler, to know where it got to; and the files→store reindex, which
// may only absence-delete a row this marker shows was already processed. A row
// awaiting its first reconciler run is a row whose file is legitimately absent,
// and without the handshake the reindex would delete it. A marker CI cannot
// read cannot serve that purpose, which is why it is tracked rather than local.
export const CAIRN_RECONCILE_STATE_FILE = ".claude/mcp-memory/context-reconcile-state.json";

// Per-machine record of the reconciler's last run, relative to the home
// directory — deliberately outside the vault. Run time is health, not shared
// position: it changes on every run, so in the tracked marker above it left the
// vault dirty after every quiet run, and that dirty file is what stopped
// kb-sync merging (argus#429).
export const CAIRN_RECONCILE_HEARTBEAT_FILE = ".argus/memory-reconcile-heartbeat.json";

// How far the marker's cursor may fall behind before a run that writes nothing
// commits it anyway (argus#772). A stdio memory_remember commits its own page,
// so the next run finds the row in step and only the marker would move. Those
// marker-only commits were 225 of 233 reconcile commits in a week, each a push
// to context. Deferring them is safe: rows past the cursor are re-scanned every
// run and stage nothing, and a key missing from reconciledKeys only stops the
// reindex absence-deleting it (ADR-006's fail-closed direction). The bound
// keeps that re-scan window to about a day of rows.
export const CAIRN_RECONCILE_BOOKKEEPING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Upper bound on the store listing the reconciler pulls per run. Only writes
// read this listing now — deletion is driven by tombstones (ADR-006), so a
// truncated listing can no longer be mistaken for a set of forgotten rows.
export const CAIRN_RECONCILE_STORE_LIMIT = 5000;

// Provenance stamped on a row that reaches the store without a `source:` tag.
// Tags are free-form and nothing enforces that a writer sets one; the
// reconciler already touches every new row, so it closes the gap (ADR-005
// decision 6). Deliberately not `source:claude-code` — an unlabelled row's
// origin is genuinely unknown, and guessing would corrupt the audit trail.
export const CAIRN_SOURCE_TAG_PREFIX = "source:";
export const CAIRN_DEFAULT_SOURCE_TAG = "source:unknown";

// Provenance memory_remember stamps itself, from the transport it runs on
// (argus#377). Callers never pass a `source:` tag — the tool rejects one — so
// a row's provenance cannot be forged and does not depend on a writer
// remembering to set it. The Worker's tag names the surface rather than a
// client: /mcp is stateless and shares one bearer token, so it has no way to
// tell claude.ai from any other caller holding that token.
export const MEMORY_SOURCE_STDIO = "source:claude-code";
export const MEMORY_SOURCE_WORKER_MCP = "source:remote-mcp";

// memory-mcp#7. A `preference` written with `applies_to` is a standing owner rule,
// and a memory alone never reaches a session's loaded instructions (memory-mcp#1).
// memory_remember tags such a row with this and returns a hint to promote it; the
// writer clears the tag, with an ordinary update, once the instruction change has
// landed. Spelled with a hyphen because the tag schema is /^[a-z0-9_-]+$/.
export const PROMOTION_PENDING_TAG = "promotion-pending";

// Recall log (memory-mcp#20). One row per recall, search hit, list entry or hook
// injection of a memory, with the session that saw it, so the memory viewer can show
// "recalled in" for each memory. `kind` says which path surfaced it. `session_start_injection`
// is reserved for a SessionStart hook that injects memories; none does today (the
// first-prompt hook is `first_prompt_list`), so no producer writes it yet.
export const RECALL_EVENT_KINDS = [
  "recall",
  "search_hit",
  "list",
  "session_start_injection",
  "first_prompt_list",
] as const;
// Older events are pruned whenever a new batch is logged. Half a year keeps the history
// the viewer shows while bounding a table that grows with every tool call.
export const RECALL_EVENT_RETENTION_DAYS = 180;
// One log call carries at most one tool result or hook listing: memory_search and
// memory_list cap at MAX_SEARCH_LIMIT, the first-prompt hook at 20.
export const MAX_RECALL_EVENTS_PER_CALL = 100;
export const MAX_SESSION_ID_LENGTH = 200;
export const DEFAULT_RECALL_QUERY_LIMIT = 1000;
export const MAX_RECALL_QUERY_LIMIT = 5000;

// memory-mcp#119. Automatic and explicit links on every memory_remember write:
// related memories, source session (SESSIONS/), and source issue/PR (ISSUES/).
export const MAX_RELATED_MEMORIES = 10;
export const MAX_AUTO_RELATED_MEMORIES = 5;
export const RELATED_MEMORIES_SEARCH_LIMIT = 10;
export const RELATED_MEMORIES_QUERY_CHARS = 500;
export const RELATED_MEMORY_MIN_SIMILARITY = 0.55;
export const MEMORY_LINKS_HEADING = "## Links";
export const MAX_SOURCE_ISSUE_LENGTH = 300;
