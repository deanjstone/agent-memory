import { hashMemoryBody } from "../utils/contentHash.js";
import type {
  Memory,
  MemoryType,
  RecallEventInput,
  RecallEventKind,
  RecallUsage,
  RecallUsageQuery,
  SearchResult,
  TombstonedMemory,
  MemoryLifecycle,
} from "../types.js";
import {
  DEFAULT_RECALL_QUERY_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_RECALL_QUERY_LIMIT,
  RECALL_EVENT_RETENTION_DAYS,
} from "../constants.js";
import type { EmbedClient, VectorSearchClient } from "./vectorSearchClient.js";

const MEMORY_COLUMNS = "id, key, content, tags, type, created_at, updated_at, content_hash, applies_to, topics, status, stale_after, superseded_by, superseded_at";
const MEMORY_COLUMNS_QUALIFIED =
  "m.id, m.key, m.content, m.tags, m.type, m.created_at, m.updated_at, m.content_hash, m.applies_to, m.topics, m.status, m.stale_after, m.superseded_by, m.superseded_at";

interface MemoryRow {
  id: string;
  key: string;
  content: string;
  tags: string; // JSON array
  type: MemoryType | null;
  created_at: string;
  updated_at: string;
  content_hash: string | null;
  applies_to: string | null; // JSON array, or NULL for "no scope stated"
  topics: string | null; // JSON array, or NULL for "no topics stated" (argus#1048)
  status: Memory["status"];
  stale_after: string | null;
  superseded_by: string | null;
  superseded_at: string | null;
}

let _db: D1Database | null = null;
let _vectorize: VectorSearchClient | null = null;
let _embed: EmbedClient | null = null;

// Called from the CF Workers entry point to inject bindings before first use
// (mirrors services/supabase.ts's now-stdio-only setRemoteClient pattern).
//
// `vectorize`/`embed` are nullable on purpose. Vectorize and Workers AI have no
// local simulation, so wrangler.test.jsonc omits both bindings and any
// deployment that has not provisioned them has neither either. Running without
// them is a supported degraded mode — D1 writes and FTS reads are unaffected,
// only semantic search is skipped — so the caller declares it by passing null.
// Before #342 the same state arrived as `undefined` wrapped in an adapter, and
// only announced itself as a TypeError from inside a catch block that logged
// and continued.
export function setBindings(
  db: D1Database,
  vectorize: VectorSearchClient | null,
  embed: EmbedClient | null
): void {
  _db = db;
  _vectorize = vectorize;
  _embed = embed;
}

function getDb(): D1Database {
  if (!_db) throw new Error("D1 binding not set — call setBindings() first");
  return _db;
}

// Both halves of the vector path are needed together — an embedding with
// nowhere to put it is as useless as an index with nothing to write — so they
// are resolved as a pair and every call site is guarded by a single null check.
function getVectorPath(): { vectorize: VectorSearchClient; embed: EmbedClient } | null {
  if (!_vectorize || !_embed) return null;
  return { vectorize: _vectorize, embed: _embed };
}

// The catch blocks around the vector path absorb a Vectorize or Workers AI
// *outage*: search degrades to FTS, the write still lands in D1, and the run
// continues. They were never meant to absorb a bug in this file, but they did —
// #342's TypeError was logged on every CI run for days while the visible
// symptom was a 5 s test timeout waiting on state that never arrived. A
// TypeError or ReferenceError here is never a remote service's fault, so it is
// rethrown and fails loudly at the call site instead.
function rethrowIfProgrammerError(err: unknown): void {
  if (err instanceof TypeError || err instanceof ReferenceError) throw err;
}

function rowToMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    key: row.key,
    content: row.content,
    tags: JSON.parse(row.tags) as string[],
    type: row.type,
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_hash: row.content_hash,
    applies_to: parseAppliesTo(row.applies_to),
    topics: parseAppliesTo(row.topics),
    status: row.status,
    stale_after: row.stale_after,
    superseded_by: row.superseded_by,
    superseded_at: row.superseded_at,
  };
}

// NULL and a stored list are different answers and both are legitimate, so the
// null is carried through rather than flattened to []. A value that somehow is
// not a JSON array is treated as unset rather than thrown on: `applies_to` is
// advisory metadata, and failing a recall over it would take out the memory
// itself for the sake of a field nothing reads yet.
function parseAppliesTo(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

async function writeFts(id: string, key: string, content: string, tags: string[]): Promise<void> {
  const db = getDb();
  await db.prepare("DELETE FROM memories_fts WHERE id = ?").bind(id).run();
  await db
    .prepare("INSERT INTO memories_fts (id, key, content, tags) VALUES (?, ?, ?, ?)")
    .bind(id, key, content, tags.join(" "))
    .run();
}

export async function upsertMemory(
  key: string,
  content: string,
  tags: string[],
  type?: MemoryType,
  appliesTo?: string[],
  topics?: string[],
  lifecycle?: MemoryLifecycle
): Promise<Memory> {
  const db = getDb();
  const normalizedKey = key.toLowerCase();
  const now = new Date().toISOString();
  const candidateId = crypto.randomUUID();
  const tagsJson = JSON.stringify(tags);
  // Stamped here rather than by the caller so every write path gets it — a
  // client that forgets would silently produce a row the reconciler can never
  // delete (ADR-006 treats a null hash as a refusal).
  const contentHash = await hashMemoryBody(content);
  // JSON-encoded to match the neighbouring `tags` column — SQLite has no array
  // type. `undefined` (not supplied) and `null` (stated as nothing) collapse to
  // the same NULL here; the tool layer rejects an empty list so only the first
  // of those can actually reach this line.
  const appliesToJson = appliesTo === undefined ? null : JSON.stringify(appliesTo);
  // Same convention: not supplied binds NULL and the upsert below keeps the
  // stored topics.
  const topicsJson = topics === undefined ? null : JSON.stringify(topics);
  const metadata = lifecycle ?? {};

  await db
    .prepare(
      `INSERT INTO memories (id, key, content, tags, type, created_at, updated_at, deleted_at, content_hash, applies_to, topics, status, stale_after, superseded_by, superseded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         content = excluded.content,
         tags = excluded.tags,
         type = excluded.type,
         updated_at = excluded.updated_at,
         deleted_at = NULL,
         content_hash = excluded.content_hash,
         -- Keep the stored scopes when the caller didn't supply any. An upsert
         -- that only changes content must not silently un-scope the memory.
         applies_to = COALESCE(excluded.applies_to, memories.applies_to),
         topics = COALESCE(excluded.topics, memories.topics),
         status = CASE WHEN ? THEN excluded.status ELSE memories.status END,
         stale_after = CASE WHEN ? THEN excluded.stale_after ELSE memories.stale_after END,
         superseded_by = CASE WHEN ? THEN excluded.superseded_by ELSE memories.superseded_by END,
         superseded_at = CASE WHEN ? THEN excluded.superseded_at ELSE memories.superseded_at END`
    )
    .bind(
      candidateId, normalizedKey, content, tagsJson, type ?? null, now, now, contentHash, appliesToJson, topicsJson,
      metadata.status ?? null, metadata.stale_after ?? null, metadata.superseded_by ?? null, metadata.superseded_at ?? null,
      Number(Object.hasOwn(metadata, "status")), Number(Object.hasOwn(metadata, "stale_after")),
      Number(Object.hasOwn(metadata, "superseded_by")), Number(Object.hasOwn(metadata, "superseded_at"))
    )
    .run();

  const row = await db
    .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE key = ?`)
    .bind(normalizedKey)
    .first<MemoryRow>();
  if (!row) throw new Error(`upsert failed for key "${normalizedKey}": row not found after write`);

  await writeFts(row.id, row.key, row.content, tags);

  const vectorPath = getVectorPath();
  if (vectorPath) {
    try {
      const vec = await vectorPath.embed.document(`${normalizedKey}: ${content}`);
      await vectorPath.vectorize.upsert(row.id, vec, { deleted: false });
    } catch (err) {
      rethrowIfProgrammerError(err);
      console.error(`Embedding/Vectorize upsert failed for "${normalizedKey}" — search may miss this memory:`, err);
    }
  }

  return rowToMemory(row);
}

export async function getMemoryByKey(key: string): Promise<Memory | null> {
  const normalizedKey = key.toLowerCase();
  const row = await getDb()
    .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE key = ? AND deleted_at IS NULL`)
    .bind(normalizedKey)
    .first<MemoryRow>();
  return row ? rowToMemory(row) : null;
}

// Stamp reconciler provenance only while the row still matches its snapshot.
// The conditional UPDATE touches tags alone, so it cannot restore stale content.
export async function stampSourceIfUnchanged(
  key: string,
  expectedUpdatedAt: string,
  tags: string[]
): Promise<Memory | null> {
  const normalizedKey = key.toLowerCase();
  const result = await getDb()
    .prepare(
      "UPDATE memories SET tags = ?, updated_at = ? WHERE key = ? AND updated_at = ? AND deleted_at IS NULL"
    )
    .bind(JSON.stringify(tags), new Date().toISOString(), normalizedKey, expectedUpdatedAt)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return null;

  const memory = await getMemoryByKey(normalizedKey);
  if (memory) await writeFts(memory.id, memory.key, memory.content, memory.tags);
  return memory;
}

// Store-side link repoint (issue #185). Touches content, content_hash and
// updated_at only, so type, tags, topics and lifecycle survive; the compare on
// updated_at refuses a row changed since the caller read it.
export async function repointMemoryContentIfUnchanged(
  key: string,
  expectedUpdatedAt: string,
  content: string
): Promise<Memory | null> {
  const normalizedKey = key.toLowerCase();
  const contentHash = await hashMemoryBody(content);
  const result = await getDb()
    .prepare(
      "UPDATE memories SET content = ?, content_hash = ?, updated_at = ? WHERE key = ? AND updated_at = ? AND deleted_at IS NULL"
    )
    .bind(content, contentHash, new Date().toISOString(), normalizedKey, expectedUpdatedAt)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return null;

  const memory = await getMemoryByKey(normalizedKey);
  if (memory) await writeFts(memory.id, memory.key, memory.content, memory.tags);
  return memory;
}

export async function searchMemories(
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT
): Promise<SearchResult[]> {
  const db = getDb();

  const vectorPath = getVectorPath();
  if (vectorPath) {
    try {
      const vec = await vectorPath.embed.query(query);
      const matches = await vectorPath.vectorize.query(vec, { topK: limit, filter: { deleted: false } });
      if (matches.length > 0) {
        const placeholders = matches.map(() => "?").join(", ");
        const { results } = await db
          .prepare(
            `SELECT ${MEMORY_COLUMNS} FROM memories WHERE id IN (${placeholders}) AND deleted_at IS NULL`
          )
          .bind(...matches.map((m) => m.id))
          .all<MemoryRow>();
        const byId = new Map(results.map((row) => [row.id, row]));
        const hydrated = matches
          .filter((m) => byId.has(m.id))
          .map((m) => ({ ...rowToMemory(byId.get(m.id)!), similarity: m.score }) as SearchResult);
        if (hydrated.length > 0) return hydrated;
      }
    } catch (err) {
      rethrowIfProgrammerError(err);
      console.error(`Semantic search failed for "${query}", falling back to FTS:`, err);
    }
  }

  const { results } = await db
    .prepare(
      `SELECT ${MEMORY_COLUMNS_QUALIFIED}
       FROM memories_fts
       JOIN memories m ON m.id = memories_fts.id
       WHERE memories_fts MATCH ? AND m.deleted_at IS NULL
       ORDER BY memories_fts.rank
       LIMIT ?`
    )
    .bind(query, limit)
    .all<MemoryRow>();
  return results.map(rowToMemory);
}

export async function listMemories(tag?: string, limit: number = DEFAULT_SEARCH_LIMIT): Promise<Memory[]> {
  const db = getDb();
  const currentOnly = "(status IS NULL OR lower(status) NOT IN ('stale','superseded','deprecated')) AND (stale_after IS NULL OR trim(stale_after) = '' OR datetime(stale_after) > datetime('now'))";
  const sql = tag
    ? `SELECT ${MEMORY_COLUMNS} FROM memories
       WHERE deleted_at IS NULL AND ${currentOnly} AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
       ORDER BY updated_at DESC LIMIT ?`
    : `SELECT ${MEMORY_COLUMNS} FROM memories WHERE deleted_at IS NULL AND ${currentOnly} ORDER BY updated_at DESC LIMIT ?`;
  const stmt = tag ? db.prepare(sql).bind(tag, limit) : db.prepare(sql).bind(limit);
  const { results } = await stmt.all<MemoryRow>();
  return results.map(rowToMemory);
}

export async function deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null> {
  const db = getDb();
  const normalizedKey = key.toLowerCase();

  const existing = await db
    .prepare("SELECT id, key, content, type FROM memories WHERE key = ? AND deleted_at IS NULL")
    .bind(normalizedKey)
    .first<{ id: string; key: string; content: string; type: MemoryType | null }>();
  if (!existing) return null;

  await db
    .prepare("UPDATE memories SET deleted_at = ? WHERE key = ?")
    .bind(new Date().toISOString(), normalizedKey)
    .run();

  const vectorPath = getVectorPath();
  if (vectorPath) {
    try {
      const vec = await vectorPath.embed.document(`${existing.key}: ${existing.content}`);
      await vectorPath.vectorize.upsert(existing.id, vec, { deleted: true });
    } catch (err) {
      rethrowIfProgrammerError(err);
      console.error(`Vectorize soft-delete flip failed for "${normalizedKey}":`, err);
    }
  }

  return { key: existing.key, type: existing.type };
}

// Tombstoned rows, for the store→files reconciler only (ADR-006). `deleted_at`
// is what tells an explicit memory_forget apart from a row that was never
// there, and only the first authorises removing a file. Ordered oldest-first so
// a truncated page is a prefix the marker can resume from rather than a hole.
export async function getTombstonedMemories(
  since: string | null,
  limit = 1000
): Promise<TombstonedMemory[]> {
  const db = getDb();
  const { results } = since
    ? await db
        .prepare(
          `SELECT key, type, deleted_at, content, content_hash FROM memories
           WHERE deleted_at IS NOT NULL AND deleted_at >= ?
           ORDER BY deleted_at ASC LIMIT ?`
        )
        .bind(since, limit)
        .all<TombstonedMemory>()
    : await db
        .prepare(
          `SELECT key, type, deleted_at, content, content_hash FROM memories
           WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT ?`
        )
        .bind(limit)
        .all<TombstonedMemory>();
  return results;
}

/**
 * Sets a live memory's topics and nothing else: the body, content hash and
 * updated_at are left alone, so the store→files reconciler sees no change and
 * stages no bytes. The backfill from the vault's pages uses this (argus#1048).
 * False when no live row has the key.
 */
export async function setMemoryTopics(key: string, topics: string[]): Promise<boolean> {
  const db = getDb();
  const normalizedKey = key.toLowerCase();
  // The memories_updated_at trigger (0001) bumps updated_at on any UPDATE that
  // leaves it unchanged, which would make a topics-only write look like an edit
  // and move every node's `updated` in the graph. An UPDATE that changes it does
  // not fire the trigger, so the first statement marks the value and the second
  // restores it; the batch applies both or neither.
  const [marked] = await db.batch([
    db
      .prepare("UPDATE memories SET topics = ?, updated_at = updated_at || '~' WHERE key = ? AND deleted_at IS NULL")
      .bind(JSON.stringify(topics), normalizedKey),
    db
      .prepare(
        "UPDATE memories SET updated_at = substr(updated_at, 1, length(updated_at) - 1) WHERE key = ? AND deleted_at IS NULL AND updated_at LIKE '%~'"
      )
      .bind(normalizedKey),
  ]);
  return (marked.meta?.changes ?? 0) > 0;
}

export async function getAllMemories(limit = 1000): Promise<Memory[]> {
  const { results } = await getDb()
    .prepare(
      `SELECT ${MEMORY_COLUMNS} FROM memories WHERE deleted_at IS NULL ORDER BY tags ASC, key ASC LIMIT ?`
    )
    .bind(limit)
    .all<MemoryRow>();
  return results.map(rowToMemory);
}

// ── recall log (memory-mcp#20) ──────────────────────────────────────────────

interface RecallUsageRow {
  memory_key: string;
  session_id: string;
  count: number;
  first_at: string;
  last_at: string;
  kinds: string;
}

// Writes one row per event, stamped now, then drops rows past the retention window. The
// prune rides on the write so the table needs no scheduled job; the occurred_at index keeps
// it cheap. An empty batch writes and prunes nothing.
export async function logRecallEvents(events: RecallEventInput[]): Promise<void> {
  if (events.length === 0) return;
  const db = getDb();
  const now = new Date();
  const occurredAt = now.toISOString();
  const cutoff = new Date(now.getTime() - RECALL_EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  await db.batch([
    ...events.map((event) =>
      db
        .prepare("INSERT INTO recall_events (memory_key, session_id, kind, occurred_at) VALUES (?, ?, ?, ?)")
        .bind(event.memory_key.toLowerCase(), event.session_id, event.kind, occurredAt)
    ),
    db.prepare("DELETE FROM recall_events WHERE occurred_at < ?").bind(cutoff),
  ]);
}

// The log grouped by (memory, session), most recently used first. The memory key is
// lowercased like every other key lookup; session ids are matched as given.
export async function queryRecallEvents(query: RecallUsageQuery): Promise<RecallUsage[]> {
  const where: string[] = [];
  const binds: Array<string | number> = [];
  if (query.memory_key !== undefined) {
    where.push("memory_key = ?");
    binds.push(query.memory_key.toLowerCase());
  }
  if (query.session_id !== undefined) {
    where.push("session_id = ?");
    binds.push(query.session_id);
  }
  if (query.kind !== undefined) {
    where.push("kind = ?");
    binds.push(query.kind);
  }
  if (query.since !== undefined) {
    where.push("occurred_at >= ?");
    binds.push(query.since);
  }
  binds.push(Math.min(query.limit ?? DEFAULT_RECALL_QUERY_LIMIT, MAX_RECALL_QUERY_LIMIT));
  const { results } = await getDb()
    .prepare(
      `SELECT memory_key, session_id, COUNT(*) AS count, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at,
              GROUP_CONCAT(DISTINCT kind) AS kinds
       FROM recall_events
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       GROUP BY memory_key, session_id
       ORDER BY last_at DESC, memory_key, session_id
       LIMIT ?`
    )
    .bind(...binds)
    .all<RecallUsageRow>();
  return results.map((row) => ({
    memory_key: row.memory_key,
    session_id: row.session_id,
    count: row.count,
    first_at: row.first_at,
    last_at: row.last_at,
    kinds: row.kinds.split(",") as RecallEventKind[],
  }));
}
