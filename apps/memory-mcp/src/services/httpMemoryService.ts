// stdio -> Worker data-plane client. Implements MemoryService by calling the
// Worker's /api/* routes, so a local stdio session reaches memory through the
// same authenticated Worker path Claude.ai uses (spec argus#252, user story 2)
// instead of holding its own Supabase credentials.
//
// Why /api/* and not the Worker's existing /mcp tool surface: MCP-over-MCP is
// lossy for two of the six MemoryService methods. `memory_forget` returns no
// structuredContent, so deleteMemory's {key, type} — which the cairn mirror
// needs to find the right file to remove — can't be recovered; and
// `memory_list` is capped at MAX_SEARCH_LIMIT (50) while getAllMemories takes
// up to 1000. The spec recommended reusing the tool surface "unless
// implementation surfaces a reason otherwise"; this is that reason.
//
// D1/Vectorize/Workers AI are Worker-only bindings, which is why this indirection
// exists at all — stdio cannot reach them directly.
import { BULK_STORE_CALL_TIMEOUT_MS, STORE_CALL_TIMEOUT_MS } from "../constants.js";
import type {
  Memory,
  MemoryService,
  MemoryType,
  MemoryLifecycle,
  RecallEventInput,
  RecallUsage,
  RecallUsageQuery,
  SearchResult,
  TombstonedMemory,
} from "../types.js";

export interface HttpMemoryServiceOptions {
  /** Worker origin, e.g. https://memory.example.com — a trailing slash is fine. */
  baseUrl: string;
  /** Same MCP_AUTH_TOKEN the Worker's /mcp route accepts. */
  token: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * How long one request may take before it is abandoned (memory-mcp#23). A Worker that
   * accepts a request and never answers would otherwise hold memory_remember until the
   * caller gives up. Default STORE_CALL_TIMEOUT_MS.
   */
  timeoutMs?: number;
}

/** Thrown for any non-2xx the caller isn't expected to treat as "absent". */
export class HttpMemoryServiceError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "HttpMemoryServiceError";
  }
}

export function createHttpMemoryService(opts: HttpMemoryServiceOptions): MemoryService {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? STORE_CALL_TIMEOUT_MS;

  // `nullable` marks the operations where 404 is a real answer (absent memory)
  // rather than a failure — callers get null instead of an exception.
  // The whole-store reads feed the reconciler and reindex, which run on a timer with nobody
  // waiting, so they get a longer bound than a tool call does.
  const bulkTimeoutMs = Math.max(timeoutMs, BULK_STORE_CALL_TIMEOUT_MS);

  async function call<T>(op: string, payload: unknown, nullable = false, limitMs = timeoutMs): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${base}/api/${op}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(limitMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new HttpMemoryServiceError(504, `Worker request ${op} timed out after ${Math.round(limitMs / 100) / 10}s`);
      }
      throw err;
    }

    if (res.status === 404 && nullable) return null as T;

    if (!res.ok) {
      // The body may not be JSON at all (a proxy's HTML error page, say), so
      // never let parsing failure mask the status the caller needs to see.
      let detail = "";
      try {
        const body = (await res.json()) as { error?: string };
        detail = body?.error ? `: ${body.error}` : "";
      } catch {
        detail = "";
      }
      throw new HttpMemoryServiceError(res.status, `Worker request ${op} failed with ${res.status}${detail}`);
    }

    return (await res.json()) as T;
  }

  return {
    stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null> {
      return call<Memory | null>("stampSourceIfUnchanged", { key, expectedUpdatedAt, tags }, true);
    },

    repointMemoryContentIfUnchanged(key: string, expectedUpdatedAt: string, content: string): Promise<Memory | null> {
      return call<Memory | null>("repointMemoryContentIfUnchanged", { key, expectedUpdatedAt, content }, true);
    },

    upsertMemory(
      key: string,
      content: string,
      tags: string[],
      type?: MemoryType,
      appliesTo?: string[],
      topics?: string[],
      lifecycle?: MemoryLifecycle
    ): Promise<Memory> {
      // Send `type`, `applies_to` and `topics` only when present — the Worker
      // distinguishes "not supplied" (leave as-is) from an explicit null, same
      // as the D1 layer does. Omitting the key is what carries that
      // distinction over the wire; sending null would not.
      const payload: {
        key: string;
        content: string;
        tags: string[];
        type?: MemoryType;
        applies_to?: string[];
        topics?: string[];
        lifecycle?: MemoryLifecycle;
      } = { key, content, tags };
      if (type !== undefined) payload.type = type;
      if (appliesTo !== undefined) payload.applies_to = appliesTo;
      if (topics !== undefined) payload.topics = topics;
      if (lifecycle !== undefined) payload.lifecycle = lifecycle;
      return call<Memory>("upsertMemory", payload);
    },

    getMemoryByKey(key: string): Promise<Memory | null> {
      return call<Memory | null>("getMemoryByKey", { key }, true);
    },

    searchMemories(query: string, limit?: number): Promise<SearchResult[]> {
      return call<SearchResult[]>("searchMemories", limit === undefined ? { query } : { query, limit });
    },

    listMemories(tag?: string, limit?: number): Promise<Memory[]> {
      const payload: { tag?: string; limit?: number } = {};
      if (tag !== undefined) payload.tag = tag;
      if (limit !== undefined) payload.limit = limit;
      return call<Memory[]>("listMemories", payload);
    },

    deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null> {
      return call<{ key: string; type: MemoryType | null } | null>("deleteMemory", { key }, true);
    },

    getAllMemories(limit?: number): Promise<Memory[]> {
      return call<Memory[]>("getAllMemories", limit === undefined ? {} : { limit }, false, bulkTimeoutMs);
    },

    async logRecallEvents(events: RecallEventInput[]): Promise<void> {
      if (events.length === 0) return;
      await call<{ logged: number }>("logRecallEvents", { events });
    },

    async queryRecallEvents(query: RecallUsageQuery): Promise<RecallUsage[]> {
      return (await call<{ usage: RecallUsage[] }>("recallEvents", query)).usage;
    },

    getTombstonedMemories(since: string | null, limit?: number): Promise<TombstonedMemory[]> {
      const payload: { since: string | null; limit?: number } = { since };
      if (limit !== undefined) payload.limit = limit;
      return call<TombstonedMemory[]>("getTombstonedMemories", payload, false, bulkTimeoutMs);
    },
  };
}
