/**
 * memoryStore.ts — the data layer the standalone runtime scripts talk to.
 *
 * Why this exists: argus#252 user story 18. The SessionStart kb-sync hook,
 * the snapshot exporter and the todo sync/import scripts each held their own
 * Supabase client. #249 repointed only the Worker; #298 repointed only stdio.
 * Left alone, these four would keep writing to Supabase after cutover and break
 * silently in a cron job nobody is watching.
 *
 * Backend selection is the same opt-in contract src/services/backendSelection.ts
 * defines for stdio: the Worker is used only when MEMORY_WORKER_URL *and*
 * MEMORY_WORKER_TOKEN are both set. Neither is set anywhere today, so every one
 * of these scripts still runs against Supabase, unchanged. That is the whole
 * point — the cutover is built and tested here, not flipped.
 *
 * Why it duplicates rather than imports src/services/{backendSelection,
 * httpMemoryService}.ts: scripts/ compiles under tsconfig.scripts.json with
 * rootDir "scripts", and deploy.sh installs the result by rsyncing
 * `dist/scripts/*.js` flat into the runtime's scripts/ directory — a compiled
 * import reaching out of that directory would resolve at build time and fail at
 * runtime. tsconfig.shared.json gets around that for src/utils modules that
 * import nothing (frontmatter, envFile, snapshot, vaultPaths) by compiling them
 * into that directory too; these two services import half of src/, so they
 * stay duplicated. test/node/memoryStore.test.ts pins the two copies
 * together: it asserts this module's backend selection agrees with
 * src selectMemoryService() across a table of environments, and that its Worker
 * requests are byte-identical to createHttpMemoryService()'s.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/** Mirrors src/constants.ts's MEMORY_TYPE_VALUES (v2, context#213) — see the header for why it isn't imported. */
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

export type MemoryType = (typeof MEMORY_TYPE_VALUES)[number];

/** Mirrors src/types.ts's Memory — see the header for why it isn't imported. */
export interface Memory {
  id: string;
  key: string;
  content: string;
  tags: string[];
  type: MemoryType | null;
  created_at: string;
  updated_at: string;
  // ADR-006 hash of the body; the Worker returns it, the Supabase backend may not.
  content_hash?: string | null;
  status?: string | null;
  stale_after?: string | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

export interface MemoryLifecycle {
  status?: string | null;
  stale_after?: string | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

/** Mirrors src/types.ts's TombstonedMemory — see the header for why it isn't imported. */
export interface TombstonedMemory {
  key: string;
  type: MemoryType | null;
  deleted_at: string;
  content_hash?: string | null;
}

/**
 * The subset of MemoryService these scripts actually need. Deliberately not the
 * full six: `searchMemories` and `getMemoryByKey` have no caller here, and a
 * method nobody calls is a method nobody notices is broken.
 */
export interface MemoryStore {
  readonly backend: "supabase" | "worker";
  upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, lifecycle?: MemoryLifecycle): Promise<Memory>;
  deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null>;
  getAllMemories(limit?: number): Promise<Memory[]>;
  // Link repoint (memory-mcp#185): the Worker's compare-and-set. Null when the row changed
  // since it was read. The Supabase backend refuses it.
  repointMemoryContentIfUnchanged(key: string, expectedUpdatedAt: string, content: string): Promise<Memory | null>;
  // The SessionStart sync reads these so it never revives a forgotten key
  // (argus#747): an upsert clears `deleted_at` on both backends.
  getTombstonedMemories(since: string | null, limit?: number): Promise<TombstonedMemory[]>;
}

export type MemoryBackend =
  | { backend: "supabase"; url: string; key: string }
  | { backend: "worker"; baseUrl: string; token: string }
  | { backend: "none" };

/**
 * Same both-or-neither rule as src/services/backendSelection.ts: a
 * half-configured Worker falls back to Supabase rather than calling the Worker
 * unauthenticated. `none` is returned when neither backend is configured — the
 * callers differ on what to do about it (the SessionStart hooks exit 0 silently,
 * the one-shot scripts exit 1), so it is reported rather than thrown here.
 */
export function chooseMemoryBackend(env: NodeJS.ProcessEnv): MemoryBackend {
  const baseUrl = env.MEMORY_WORKER_URL?.trim();
  const token = env.MEMORY_WORKER_TOKEN?.trim();
  if (baseUrl && token) return { backend: "worker", baseUrl, token };

  const url = env.LOCAL_SUPABASE_URL ?? env.SUPABASE_URL;
  const key = env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) return { backend: "supabase", url, key };

  return { backend: "none" };
}

const MEMORY_COLUMNS = "id, key, content, tags, type, created_at, updated_at, status, stale_after, superseded_by, superseded_at";

/** Thrown for any non-2xx the caller isn't expected to treat as "absent". */
export class MemoryStoreError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "MemoryStoreError";
  }
}

export interface CreateMemoryStoreOptions {
  /** Injectable for tests; defaults to global fetch. Worker backend only. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to a real client. Supabase backend only. */
  supabaseClient?: SupabaseClient;
}

function createWorkerStore(baseUrl: string, token: string, fetchImpl: typeof fetch): MemoryStore {
  const base = baseUrl.replace(/\/+$/, "");

  // Mirrors src/services/httpMemoryService.ts's call(): POST /api/<op>, bearer
  // auth, 404 meaning "absent" only where the caller expects it.
  async function call<T>(op: string, payload: unknown, nullable = false): Promise<T> {
    const res = await fetchImpl(`${base}/api/${op}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (res.status === 404 && nullable) return null as T;

    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { error?: string };
        detail = body?.error ? `: ${body.error}` : "";
      } catch {
        detail = "";
      }
      throw new MemoryStoreError(res.status, `Worker request ${op} failed with ${res.status}${detail}`);
    }

    return (await res.json()) as T;
  }

  return {
    backend: "worker",
    upsertMemory(key, content, tags, type, lifecycle) {
      const args: { key: string; content: string; tags: string[]; type?: MemoryType; lifecycle?: MemoryLifecycle } = {
        key,
        content,
        tags,
      };
      if (type !== undefined) args.type = type;
      if (lifecycle !== undefined) args.lifecycle = lifecycle;
      return call<Memory>("upsertMemory", args);
    },
    deleteMemory(key) {
      return call<{ key: string; type: MemoryType | null } | null>("deleteMemory", { key }, true);
    },
    getAllMemories(limit) {
      return call<Memory[]>("getAllMemories", limit === undefined ? {} : { limit });
    },
    repointMemoryContentIfUnchanged(key, expectedUpdatedAt, content) {
      return call<Memory | null>("repointMemoryContentIfUnchanged", { key, expectedUpdatedAt, content }, true);
    },
    getTombstonedMemories(since, limit) {
      const args: { since: string | null; limit?: number } = { since };
      if (limit !== undefined) args.limit = limit;
      return call<TombstonedMemory[]>("getTombstonedMemories", args);
    },
  };
}

function createSupabaseStore(client: SupabaseClient): MemoryStore {
  return {
    backend: "supabase",

    // Key normalisation matches src/services/{supabase,d1}.ts, so a key written
    // by a script and a key written by memory_remember land on the same row —
    // and so the two backends agree on what getAllMemories() will hand back.
    async upsertMemory(key, content, tags, type, lifecycle) {
      const normalizedKey = key.toLowerCase();
      const row: Record<string, unknown> = { key: normalizedKey, content, tags, deleted_at: null };
      if (type !== undefined) row.type = type;
      if (lifecycle) Object.assign(row, lifecycle);
      const { data, error } = await client
        .from("memories")
        .upsert(row, { onConflict: "key" })
        .select(MEMORY_COLUMNS)
        .single();
      if (error) throw new Error(`upsert failed for key "${normalizedKey}": ${error.message}`);
      return data as Memory;
    },

    async deleteMemory(key) {
      const normalizedKey = key.toLowerCase();
      const { data, error } = await client
        .from("memories")
        .update({ deleted_at: new Date().toISOString() })
        .eq("key", normalizedKey)
        .is("deleted_at", null)
        .select("key, type")
        .maybeSingle();
      if (error) throw new Error(`delete failed for key "${normalizedKey}": ${error.message}`);
      return data as { key: string; type: MemoryType | null } | null;
    },

    async repointMemoryContentIfUnchanged() {
      throw new Error("The link repoint needs the Worker's store; set MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN");
    },

    async getAllMemories(limit = 1000) {
      const { data, error } = await client
        .from("memories")
        .select(MEMORY_COLUMNS)
        .is("deleted_at", null)
        .order("tags", { ascending: true })
        .order("key", { ascending: true })
        .limit(limit);
      if (error) throw new Error(`getAllMemories failed (limit ${limit}): ${error.message}`);
      return (data ?? []) as Memory[];
    },

    // Same query as src/services/supabase.ts's getTombstonedMemories.
    async getTombstonedMemories(since, limit = 1000) {
      let query = client
        .from("memories")
        .select("key, type, deleted_at, content_hash")
        .not("deleted_at", "is", null);
      if (since) query = query.gte("deleted_at", since);
      const { data, error } = await query.order("deleted_at", { ascending: true }).limit(limit);
      if (error) throw new Error(`tombstone listing failed (since ${since ?? "never"}): ${error.message}`);
      return (data ?? []) as TombstonedMemory[];
    },
  };
}

/** Returns null when no backend is configured — see chooseMemoryBackend. */
export function createMemoryStore(
  env: NodeJS.ProcessEnv,
  opts: CreateMemoryStoreOptions = {}
): MemoryStore | null {
  const selected = chooseMemoryBackend(env);
  if (selected.backend === "none") return null;
  if (selected.backend === "worker") {
    return createWorkerStore(selected.baseUrl, selected.token, opts.fetchImpl ?? fetch);
  }
  return createSupabaseStore(
    opts.supabaseClient ?? createClient(selected.url, selected.key, { auth: { persistSession: false } })
  );
}

/** Describes the active backend for a script's startup log line. */
export function describeBackend(store: MemoryStore, env: NodeJS.ProcessEnv): string {
  return store.backend === "worker" ? `Worker at ${env.MEMORY_WORKER_URL}` : "Supabase";
}
