import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { Memory, MemoryLifecycle, MemoryType, RecallEventInput, RecallUsage, RecallUsageQuery, SearchResult, TombstonedMemory } from "../types.js";
import { hashMemoryBody } from "../utils/contentHash.js";
import { isMemoryOutOfDate } from "../utils/memoryStaleness.js";
import { DEFAULT_SEARCH_LIMIT } from "../constants.js";
import { embedDocument, embedQuery, isEmbeddingEnabled } from "./embedding.js";

const MEMORY_COLUMNS =
  "id, key, content, tags, type, created_at, updated_at, content_hash, applies_to, status, stale_after, superseded_by, superseded_at";

// stdio-only data layer (src/index.ts). The CF Worker transport (src/worker.ts)
// uses services/d1.ts instead — D1/Vectorize/Workers AI are Worker bindings,
// unreachable from a stdio Node process. See docs/decisions/ for the SQLite
// cutover (argus#242/#243).
let _client: SupabaseClient | null = null;

function getClient(): SupabaseClient {
  if (_client) return _client;
  // Prefer local Supabase instance when LOCAL_SUPABASE_URL is set (stdio transport)
  const localUrl = process.env.LOCAL_SUPABASE_URL;
  const localKey = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY;
  if (localUrl && localKey) {
    _client = createClient(localUrl, localKey, { auth: { persistSession: false } });
    return _client;
  }
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  }
  _client = createClient(url, key, { auth: { persistSession: false } });
  return _client;
}

export async function upsertMemory(
  key: string,
  content: string,
  tags: string[],
  type?: MemoryType,
  appliesTo?: string[],
  // The Supabase backend is the legacy stdio fallback and has no topics column
  // (argus#1048 added one to D1 only), so topics are accepted and not stored.
  _topics?: string[],
  lifecycle?: MemoryLifecycle
): Promise<Memory> {
  const normalizedKey = key.toLowerCase();

  let embedding: string | undefined;
  if (isEmbeddingEnabled()) {
    try {
      const vec = await embedDocument(`${normalizedKey}: ${content}`);
      embedding = JSON.stringify(vec);
    } catch (err) {
      console.error(`Embedding failed for "${normalizedKey}" — storing without vector:`, err);
    }
  }

  // Stamped on the write path, not by the caller — a client that forgot would
  // produce a row the reconciler can never delete, since ADR-006 treats a null
  // hash as a refusal rather than a match.
  const row: Record<string, unknown> = {
    key: normalizedKey,
    content,
    tags,
    deleted_at: null,
    content_hash: await hashMemoryBody(content),
  };
  if (embedding !== undefined) row.embedding = embedding;
  if (type !== undefined) row.type = type;
  // Postgres text[] — sent only when supplied, so an upsert that omits it
  // leaves the stored scopes alone rather than nulling them. Same
  // "not supplied" vs "explicit null" distinction `type` already relies on.
  if (appliesTo !== undefined) row.applies_to = appliesTo;
  if (lifecycle?.status !== undefined) row.status = lifecycle.status;
  if (lifecycle?.stale_after !== undefined) row.stale_after = lifecycle.stale_after;
  if (lifecycle?.superseded_by !== undefined) row.superseded_by = lifecycle.superseded_by;
  if (lifecycle?.superseded_at !== undefined) row.superseded_at = lifecycle.superseded_at;

  // deleted_at: null ensures a previously soft-deleted key is resurrected on re-remember
  const { data, error } = await getClient()
    .from("memories")
    .upsert(row, { onConflict: "key" })
    .select(MEMORY_COLUMNS)
    .single();
  if (error) throw new Error(`upsert failed for key "${normalizedKey}": ${error.message}`);
  return data as Memory;
}

export async function getMemoryByKey(key: string): Promise<Memory | null> {
  const normalizedKey = key.toLowerCase();
  const { data, error } = await getClient()
    .from("memories")
    .select(MEMORY_COLUMNS)
    .eq("key", normalizedKey)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`recall failed for key "${normalizedKey}": ${error.message}`);
  return data as Memory | null;
}

// The link repoint (issue #185) is a Worker-only write: the Supabase fallback
// has no compare-and-set on updated_at that the repoint script could rely on.
export async function repointMemoryContentIfUnchanged(): Promise<Memory | null> {
  throw new Error("The link repoint needs the Worker's store; set MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN");
}

// Add reconciler provenance only if the row still matches the snapshot it read.
// A concurrent memory_remember changes updated_at, so this metadata write
// cannot restore the older snapshot's content over it.
export async function stampSourceIfUnchanged(
  key: string,
  expectedUpdatedAt: string,
  tags: string[]
): Promise<Memory | null> {
  const normalizedKey = key.toLowerCase();
  const { data, error } = await getClient()
    .from("memories")
    .update({ tags })
    .eq("key", normalizedKey)
    .eq("updated_at", expectedUpdatedAt)
    .is("deleted_at", null)
    .select(MEMORY_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`source stamp failed for key "${normalizedKey}": ${error.message}`);
  return data as Memory | null;
}

export async function searchMemories(
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT
): Promise<SearchResult[]> {
  if (isEmbeddingEnabled()) {
    try {
      const vec = await embedQuery(query);
      const { data, error } = await getClient().rpc("search_memories_semantic", {
        query_embedding: JSON.stringify(vec),
        match_count: limit,
      });
      if (error) throw new Error(error.message);
      if (data && data.length > 0) {
        const ranked = data as Array<{ id: string; similarity: number }>;
        const { data: rows, error: rowError } = await getClient()
          .from("memories")
          .select(MEMORY_COLUMNS)
          .is("deleted_at", null)
          .in("id", ranked.map((row) => row.id));
        if (rowError) throw new Error(rowError.message);
        const byId = new Map((rows ?? []).map((row) => [row.id, row as Memory]));
        const hydrated = ranked.flatMap((rankedMemory) => {
          const memory = byId.get(rankedMemory.id);
          return memory ? [{ ...memory, similarity: rankedMemory.similarity }] : [];
        });
        if (hydrated.length > 0) return hydrated;
      }
    } catch (err) {
      console.error("Semantic search failed, falling back to FTS:", err);
    }
  }

  const { data, error } = await getClient()
    .from("memories")
    .select(MEMORY_COLUMNS)
    .is("deleted_at", null)
    .textSearch("fts", query, { type: "websearch", config: "english" })
    .order("fts", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`search failed for query "${query}" (limit ${limit}): ${error.message}`);
  return (data ?? []) as SearchResult[];
}

export async function listMemories(
  tag?: string,
  limit: number = DEFAULT_SEARCH_LIMIT
): Promise<Memory[]> {
  let q = getClient()
    .from("memories")
    .select(MEMORY_COLUMNS)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false })
    .limit(1000);
  if (tag) q = q.contains("tags", [tag]);
  const { data, error } = await q;
  if (error) {
    const tagInfo = tag ? ` (tag filter: "${tag}")` : "";
    throw new Error(`list failed${tagInfo} (limit ${limit}): ${error.message}`);
  }
  return (data ?? []).filter((memory) => !isMemoryOutOfDate(memory as Memory)).slice(0, limit) as Memory[];
}

export async function deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null> {
  const normalizedKey = key.toLowerCase();
  const { data, error } = await getClient()
    .from("memories")
    .update({ deleted_at: new Date().toISOString() })
    .eq("key", normalizedKey)
    .is("deleted_at", null)
    .select("key, type")
    .maybeSingle();
  if (error) throw new Error(`delete failed for key "${normalizedKey}": ${error.message}`);
  return data as { key: string; type: MemoryType | null } | null;
}

// Tombstoned rows, for the store→files reconciler only (ADR-006). An explicit
// `deleted_at` is the one signal that authorises removing a mirror file; a row
// merely absent from the store never does. Oldest-first, so a truncated page is
// a prefix the marker resumes from rather than a hole it skips past.
export async function getTombstonedMemories(
  since: string | null,
  limit = 1000
): Promise<TombstonedMemory[]> {
  let query = getClient()
    .from("memories")
    .select("key, type, deleted_at, content, content_hash")
    .not("deleted_at", "is", null);
  if (since) query = query.gte("deleted_at", since);
  const { data, error } = await query.order("deleted_at", { ascending: true }).limit(limit);
  if (error) throw new Error(`tombstone listing failed (since ${since ?? "never"}): ${error.message}`);
  return (data ?? []) as TombstonedMemory[];
}

export async function getAllMemories(limit = 1000): Promise<Memory[]> {
  const { data, error } = await getClient()
    .from("memories")
    .select(MEMORY_COLUMNS)
    .is("deleted_at", null)
    .order("tags", { ascending: true })
    .order("key", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`snapshot failed (limit ${limit}): ${error.message}`);
  return (data ?? []) as Memory[];
}

// The recall log (memory-mcp#20) lives in D1 only, like topics: this is the legacy
// fallback and keeps none. Logging is a no-op so a session on this backend works as before;
// a query throws, because "no usage" would be a wrong answer from a log that does not exist.
export async function logRecallEvents(_events: RecallEventInput[]): Promise<void> {}

export async function queryRecallEvents(_query: RecallUsageQuery): Promise<RecallUsage[]> {
  throw new Error("The recall log is stored in the Worker's D1 database; set MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN to query it");
}
