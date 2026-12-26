import type { MEMORY_STATUS_VALUES, MEMORY_TYPE_VALUES, RECALL_EVENT_KINDS } from "./constants.js";

export type MemoryType = (typeof MEMORY_TYPE_VALUES)[number];
export type MemoryStatus = (typeof MEMORY_STATUS_VALUES)[number];

export interface MemoryLifecycle {
  status?: MemoryStatus | null;
  stale_after?: string | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

export type RecallEventKind = (typeof RECALL_EVENT_KINDS)[number];

// One memory surfaced to one session (memory-mcp#20). `memory_key` is the memory's key,
// the same id the graph and the viewer use; the event outlives a forgotten memory.
export interface RecallEventInput {
  memory_key: string;
  session_id: string;
  kind: RecallEventKind;
}

// The recall log, grouped by memory and session. Filter by memory_key for "sessions that
// used memory X", by session_id for "memories used in session Y", by neither for the
// viewer's whole export.
export interface RecallUsageQuery {
  memory_key?: string;
  session_id?: string;
  kind?: RecallEventKind;
  // Only events at or after this ISO timestamp.
  since?: string;
  // Groups returned, most recently used first.
  limit?: number;
}

export interface RecallUsage {
  memory_key: string;
  session_id: string;
  count: number;
  first_at: string;
  last_at: string;
  kinds: RecallEventKind[];
}

export interface Memory {
  id: string;
  key: string;
  content: string;
  tags: string[];
  type: MemoryType | null;
  created_at: string;
  updated_at: string;
  // Hash of the mirror file's body below the frontmatter, as last written by a
  // sanctioned writer (ADR-006). The reconciler refuses to delete a file whose
  // body no longer hashes to this, so an edit made outside the write path is
  // surfaced rather than clobbered. Null on rows written before the column
  // existed, and a null is a refusal, not a match.
  content_hash?: string | null;
  // Scopes this memory is relevant to (argus#268): repo names, broad domains,
  // or both — see utils/appliesTo.ts for what counts as either. Null means no
  // scope was ever stated, which is not the same claim as "applies nowhere";
  // the write path rejects an empty list so the two can't be confused.
  applies_to?: string[] | null;
  // Topic slugs (ADR-009, argus#1048): the list the vault page carries in its
  // `topics:` frontmatter. Null means none was ever stated to the store, which
  // is not the same claim as "belongs to no topic" — rows written before
  // migration 0007 are null until the vault backfill reaches them.
  topics?: string[] | null;
  // Optional lifecycle metadata: absence keeps legacy memories current.
  status?: MemoryStatus | null;
  stale_after?: string | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

export interface SearchResult extends Memory {
  rank?: number;
  similarity?: number;
}

// Shared shape between services/supabase.ts (stdio) and services/d1.ts (CF
// Worker) — lets tools/memory.ts call either data layer without knowing which
// one it's talking to. See RegisterMemoryToolsOptions.service.
export interface MemoryService {
  stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null>;
  // Store-side link repoint (issue #185): replaces the body and its hash only while the row
  // still carries the updated_at it was read at. Type, tags, topics and lifecycle are kept.
  repointMemoryContentIfUnchanged(key: string, expectedUpdatedAt: string, content: string): Promise<Memory | null>;
  upsertMemory(
    key: string,
    content: string,
    tags: string[],
    type?: MemoryType,
    appliesTo?: string[],
    topics?: string[],
    lifecycle?: MemoryLifecycle
  ): Promise<Memory>;
  getMemoryByKey(key: string): Promise<Memory | null>;
  searchMemories(query: string, limit?: number): Promise<SearchResult[]>;
  listMemories(tag?: string, limit?: number): Promise<Memory[]>;
  deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null>;
  getAllMemories(limit?: number): Promise<Memory[]>;
  // The recall log (memory-mcp#20). D1 holds it; the Supabase fallback keeps none, so there
  // logging is a no-op and a query throws rather than answer "no usage" for a log it lacks.
  logRecallEvents(events: RecallEventInput[]): Promise<void>;
  queryRecallEvents(query: RecallUsageQuery): Promise<RecallUsage[]>;
  // Rows tombstoned at or after `since` (all of them when null). Only the
  // store→files reconciler needs this — an explicit tombstone is the one signal
  // that authorises it to remove a file (ADR-006).
  getTombstonedMemories(since: string | null, limit?: number): Promise<TombstonedMemory[]>;
}

// A soft-deleted row, as the reconciler sees it. `memory_forget` sets
// `deleted_at` and leaves the row, which is what lets a tombstone be told apart
// from a row that was simply never there — the distinction ADR-006 turns on.
export interface TombstonedMemory {
  key: string;
  type: MemoryType | null;
  deleted_at: string;
  // The body the store still holds. An untyped tombstone has no recorded hash,
  // so its deletion gate hashes this instead (ADR-006 amendment, argus#762).
  content?: string | null;
  content_hash?: string | null;
}
