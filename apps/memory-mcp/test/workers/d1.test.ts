import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  setBindings,
  upsertMemory,
  getMemoryByKey,
  searchMemories,
  listMemories,
  deleteMemory,
  getAllMemories,
} from "../../src/services/d1.js";
import type { EmbedClient, VectorMatch, VectorMetadata, VectorSearchClient } from "../../src/services/vectorSearchClient.js";

// In-memory fake standing in for the real Vectorize binding + Workers AI —
// neither is simulated by @cloudflare/vitest-pool-workers (unlike D1), so
// services/d1.ts takes both as injected dependencies (setBindings) precisely
// so tests can supply fakes here instead of hitting real Cloudflare services.
class FakeVectorSearchClient implements VectorSearchClient {
  vectors = new Map<string, { values: number[]; metadata: VectorMetadata }>();

  async upsert(id: string, values: number[], metadata: VectorMetadata): Promise<void> {
    this.vectors.set(id, { values, metadata });
  }

  async query(vector: number[], opts: { topK: number; filter?: VectorMetadata }): Promise<VectorMatch[]> {
    const candidates = [...this.vectors.entries()].filter(([, v]) => {
      if (!opts.filter) return true;
      return Object.entries(opts.filter).every(([k, val]) => v.metadata[k] === val);
    });
    const scored = candidates.map(([id, v]) => ({ id, score: cosineSimilarity(vector, v.values) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, opts.topK);
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Deterministic fake embedding: a small "hashing trick" bag-of-words vector —
// each lowercase word hashes into one of VOCAB_DIMS buckets, incrementing
// that dimension. This is a much better proxy for semantic similarity than a
// raw character-code sum (which loses word boundaries entirely and collides
// easily): near-identical text produces near-identical vectors, and
// unrelated text lands in mostly-disjoint buckets.
const VOCAB_DIMS = 64;

function hashWord(word: string): number {
  let h = 0;
  for (let i = 0; i < word.length; i++) {
    h = (h * 31 + word.charCodeAt(i)) >>> 0;
  }
  return h % VOCAB_DIMS;
}

function fakeVector(text: string): number[] {
  const vec = new Array(VOCAB_DIMS).fill(0);
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    vec[hashWord(word)] += 1;
  }
  return vec;
}

const fakeEmbed: EmbedClient = {
  document: async (text: string) => fakeVector(text),
  query: async (text: string) => fakeVector(text),
};

// Simulates a *bug* rather than an outage: the exact TypeError the Worker
// produced in #342 when it built an embed client around an undefined `AI`
// binding and then called `.run` on it. The catch blocks around the vector
// path exist to absorb an outage; absorbing this as well is what let the
// failure sit on main, logged but never asserted on.
const TYPE_ERROR_MESSAGE = "Cannot read properties of undefined (reading 'run')";

const brokenEmbed: EmbedClient = {
  document: async () => {
    throw new TypeError(TYPE_ERROR_MESSAGE);
  },
  query: async () => {
    throw new TypeError(TYPE_ERROR_MESSAGE);
  },
};

// Simulates a transient Workers AI/Vectorize outage on the query path only —
// used to exercise searchMemories()'s fall-through to FTS, which in normal
// operation (any non-deleted vector present) never happens on its own since
// Vectorize always returns its topK nearest neighbors regardless of how
// relevant they are, exactly like the Postgres RPC it replaces.
const failingQueryEmbed: EmbedClient = {
  document: fakeEmbed.document,
  query: async () => {
    throw new Error("simulated embedding failure");
  },
};

let vectorize: FakeVectorSearchClient;

beforeEach(async () => {
  await env.DB.exec("DELETE FROM memories_fts");
  await env.DB.exec("DELETE FROM memories");
  vectorize = new FakeVectorSearchClient();
  setBindings(env.DB, vectorize, fakeEmbed);
});

describe("upsertMemory", () => {
  it("inserts a new memory and writes it to FTS + Vectorize", async () => {
    const memory = await upsertMemory("decision/foo/status", "foo is on track", ["decision"], "decision");

    expect(memory.key).toBe("decision/foo/status");
    expect(memory.content).toBe("foo is on track");
    expect(memory.tags).toEqual(["decision"]);
    expect(memory.type).toBe("decision");
    expect(memory.id).toBeTruthy();

    const ftsRow = await env.DB.prepare("SELECT id FROM memories_fts WHERE id = ?")
      .bind(memory.id)
      .first();
    expect(ftsRow).not.toBeNull();

    expect(vectorize.vectors.has(memory.id)).toBe(true);
    expect(vectorize.vectors.get(memory.id)?.metadata).toEqual({ deleted: false });
  });

  it("normalizes the key to lowercase", async () => {
    const memory = await upsertMemory("Decision/Foo/Status", "content", [], undefined);
    expect(memory.key).toBe("decision/foo/status");
  });

  it("updates in place on a second upsert with the same key, keeping the same id", async () => {
    const first = await upsertMemory("k", "v1", [], undefined);
    const second = await upsertMemory("k", "v2", ["tag"], "pattern");

    expect(second.id).toBe(first.id);
    expect(second.content).toBe("v2");
    expect(second.tags).toEqual(["tag"]);
    expect(second.type).toBe("pattern");
  });

  it("resurrects a soft-deleted memory on re-remember", async () => {
    const created = await upsertMemory("k", "v1", [], undefined);
    await deleteMemory("k");
    expect(await getMemoryByKey("k")).toBeNull();

    const resurrected = await upsertMemory("k", "v2", [], undefined);
    expect(resurrected.id).toBe(created.id);
    expect(await getMemoryByKey("k")).not.toBeNull();
  });

  // argus#268. Runs against real (simulated) D1 with migrations/0003 applied,
  // so it is evidence for the migration as much as for the code.
  it("round-trips applies_to through the JSON-encoded column", async () => {
    const memory = await upsertMemory("k", "v", [], "fact", ["argus", "wsl2"]);
    expect(memory.applies_to).toEqual(["argus", "wsl2"]);
    expect(await getMemoryByKey("k")).toMatchObject({ applies_to: ["argus", "wsl2"] });
  });

  // NULL, not []. "No scope stated" is a distinct answer from "applies
  // nowhere", and flattening it here would lose the only signal a consumer has
  // for telling a pre-#268 row from a deliberately scoped one.
  it("leaves applies_to null when none is supplied", async () => {
    const memory = await upsertMemory("k", "v", [], "fact");
    expect(memory.applies_to).toBeNull();
  });

  // An upsert that only changes content must not silently un-scope the memory
  // — every non-stdio writer calls this without scopes today.
  it("keeps the stored scopes when a later upsert omits them", async () => {
    await upsertMemory("k", "v1", [], "fact", ["argus"]);
    const second = await upsertMemory("k", "v2", [], "fact");

    expect(second.content).toBe("v2");
    expect(second.applies_to).toEqual(["argus"]);
  });

  it("replaces the stored scopes when a later upsert supplies new ones", async () => {
    await upsertMemory("k", "v", [], "fact", ["argus"]);
    const second = await upsertMemory("k", "v", [], "fact", ["homelab"]);
    expect(second.applies_to).toEqual(["homelab"]);
  });

  it("round-trips and clears lifecycle fields", async () => {
    const stale = await upsertMemory("k", "body", ["fact"], "fact", undefined, undefined, {
      status: "superseded",
      stale_after: "2026-12-01",
      superseded_by: "fact_new",
      superseded_at: "2026-12-01T12:00:00Z",
    });
    expect(stale).toMatchObject({
      status: "superseded",
      stale_after: "2026-12-01",
      superseded_by: "fact_new",
      superseded_at: "2026-12-01T12:00:00Z",
    });

    const cleared = await upsertMemory("k", "body", ["fact"], "fact", undefined, undefined, {
      status: null,
      stale_after: null,
      superseded_by: null,
      superseded_at: null,
    });
    expect(cleared).toMatchObject({ status: null, stale_after: null, superseded_by: null, superseded_at: null });
  });
});

describe("getMemoryByKey", () => {
  it("returns the memory when it exists", async () => {
    await upsertMemory("k", "v", ["a", "b"], "reference");
    const found = await getMemoryByKey("k");
    expect(found?.content).toBe("v");
    expect(found?.tags).toEqual(["a", "b"]);
  });

  it("returns null when the key doesn't exist", async () => {
    expect(await getMemoryByKey("nope")).toBeNull();
  });

  it("returns null for a soft-deleted key", async () => {
    await upsertMemory("k", "v", [], undefined);
    await deleteMemory("k");
    expect(await getMemoryByKey("k")).toBeNull();
  });

  it("is case-insensitive on the key", async () => {
    await upsertMemory("MixedCase", "v", [], undefined);
    expect(await getMemoryByKey("mixedcase")).not.toBeNull();
  });
});

describe("listMemories", () => {
  it("omits out-of-date rows while preserving them in search", async () => {
    await upsertMemory("fact/old", "old knowledge", ["fact"], "fact", undefined, undefined, { status: "stale" });
    await upsertMemory("fact/current", "old knowledge", ["fact"], "fact");

    expect((await listMemories(undefined, 10)).map((memory) => memory.key)).toEqual(["fact/current"]);
    expect((await searchMemories("knowledge", 10)).map((memory) => memory.key)).toContain("fact/old");
  });

  it("lists all non-deleted memories ordered by updated_at desc", async () => {
    await upsertMemory("a", "va", [], undefined);
    await upsertMemory("b", "vb", [], undefined);
    const all = await listMemories(undefined, 10);
    expect(all.map((m) => m.key).sort()).toEqual(["a", "b"]);
  });

  it("filters by tag using JSON1 containment", async () => {
    await upsertMemory("a", "va", ["decision"], undefined);
    await upsertMemory("b", "vb", ["pattern"], undefined);
    const projectOnly = await listMemories("decision", 10);
    expect(projectOnly.map((m) => m.key)).toEqual(["a"]);
  });

  it("excludes soft-deleted memories", async () => {
    await upsertMemory("a", "va", [], undefined);
    await deleteMemory("a");
    expect(await listMemories(undefined, 10)).toEqual([]);
  });

  it("respects the limit", async () => {
    await upsertMemory("a", "va", [], undefined);
    await upsertMemory("b", "vb", [], undefined);
    const limited = await listMemories(undefined, 1);
    expect(limited).toHaveLength(1);
  });
});

describe("deleteMemory", () => {
  it("soft-deletes and returns the key/type", async () => {
    await upsertMemory("k", "v", [], "fact");
    const result = await deleteMemory("k");
    expect(result).toEqual({ key: "k", type: "fact" });
    expect(await getMemoryByKey("k")).toBeNull();
  });

  it("flips the vector's deleted metadata to true", async () => {
    const memory = await upsertMemory("k", "v", [], undefined);
    await deleteMemory("k");
    expect(vectorize.vectors.get(memory.id)?.metadata).toEqual({ deleted: true });
  });

  it("returns null for an already-deleted key (idempotent)", async () => {
    await upsertMemory("k", "v", [], undefined);
    await deleteMemory("k");
    expect(await deleteMemory("k")).toBeNull();
  });

  it("returns null for a key that never existed", async () => {
    expect(await deleteMemory("nope")).toBeNull();
  });
});

describe("getAllMemories", () => {
  it("returns all non-deleted memories, excludes soft-deleted", async () => {
    await upsertMemory("a", "va", [], undefined);
    await upsertMemory("b", "vb", [], undefined);
    await deleteMemory("b");
    const all = await getAllMemories();
    expect(all.map((m) => m.key)).toEqual(["a"]);
  });
});

describe("searchMemories", () => {
  it("finds results via FTS when semantic search is unavailable", async () => {
    // Vectorize always returns its topK nearest neighbors regardless of
    // relevance (same as the Postgres RPC it replaces), so in normal
    // operation the semantic path never yields to FTS on its own. Rebind
    // with a query-embedding failure to exercise the actual fallback
    // condition — a transient Workers AI/Vectorize outage.
    setBindings(env.DB, vectorize, failingQueryEmbed);
    await upsertMemory("k1", "the quick brown fox", [], undefined);
    await upsertMemory("k2", "something else entirely", [], undefined);

    const results = await searchMemories("brown", 10);
    expect(results.map((r) => r.key)).toContain("k1");
    expect(results.map((r) => r.key)).not.toContain("k2");
  });

  it("finds results via Vectorize semantic search when the query text overlaps enough", async () => {
    await upsertMemory("k1", "argus deploy pipeline notes", [], undefined);
    await upsertMemory("k2", "unrelated content about gardening", [], undefined);

    // The fake embedding is a word-hash bag-of-words vector, so a query
    // sharing most of its words with k1's content should score it highest
    // via Vectorize, without relying on FTS token overlap at all.
    const results = await searchMemories("argus deploy pipeline notes", 10);
    expect(results[0]?.key).toBe("k1");
    expect(results[0]?.similarity).toBeGreaterThan(0);
  });

  it("excludes soft-deleted memories from FTS fallback", async () => {
    setBindings(env.DB, vectorize, failingQueryEmbed);
    await upsertMemory("k1", "the quick brown fox", [], undefined);
    await deleteMemory("k1");
    const results = await searchMemories("brown", 10);
    expect(results.map((r) => r.key)).not.toContain("k1");
  });

  it("respects the limit", async () => {
    await upsertMemory("k1", "match term match term", [], undefined);
    await upsertMemory("k2", "match term match term", [], undefined);
    await upsertMemory("k3", "match term match term", [], undefined);
    const results = await searchMemories("match", 2);
    expect(results.length).toBeLessThanOrEqual(2);
  });
});

describe("no vector bindings configured", () => {
  // wrangler.test.jsonc omits the Vectorize and Workers AI bindings because
  // neither has a local simulation, so under test the Worker genuinely builds
  // this service with neither — and the same is true of any deployment that
  // has not provisioned them. That is a supported degraded mode (D1 + FTS keep
  // working), so it is declared by passing null rather than discovered as a
  // TypeError from inside a catch block. See #342.
  beforeEach(() => {
    setBindings(env.DB, null, null);
  });

  it("still writes to D1 and FTS on upsert", async () => {
    const memory = await upsertMemory("k", "v", ["t"], "decision");
    expect(memory.content).toBe("v");

    const ftsRow = await env.DB.prepare("SELECT id FROM memories_fts WHERE id = ?")
      .bind(memory.id)
      .first();
    expect(ftsRow).not.toBeNull();
  });

  it("still soft-deletes", async () => {
    await upsertMemory("k", "v", [], "fact");
    expect(await deleteMemory("k")).toEqual({ key: "k", type: "fact" });
    expect(await getMemoryByKey("k")).toBeNull();
  });

  it("serves search from FTS", async () => {
    await upsertMemory("k1", "the quick brown fox", [], undefined);
    await upsertMemory("k2", "something else entirely", [], undefined);

    const results = await searchMemories("brown", 10);
    expect(results.map((r) => r.key)).toContain("k1");
    expect(results.map((r) => r.key)).not.toContain("k2");
  });

  it("logs nothing — an absent binding is a configuration fact, not a failure", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await upsertMemory("k", "v", [], undefined);
      await searchMemories("v", 10);
      await deleteMemory("k");
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a programmer error in the vector path", () => {
  // Each of these three call sites wraps the vector path in a catch that logs
  // and continues, which is right for an outage and wrong for a bug: #342's
  // TypeError was logged on every run for days while the suite reported the
  // symptom as a 5 s timeout. Operational failures are still absorbed (see the
  // failingQueryEmbed cases above); TypeErrors are not.
  it("surfaces from upsertMemory", async () => {
    setBindings(env.DB, vectorize, brokenEmbed);
    await expect(upsertMemory("k", "v", [], undefined)).rejects.toThrow(TypeError);
  });

  it("surfaces from deleteMemory", async () => {
    await upsertMemory("k", "v", [], undefined);
    setBindings(env.DB, vectorize, brokenEmbed);
    await expect(deleteMemory("k")).rejects.toThrow(TypeError);
  });

  it("surfaces from searchMemories rather than silently degrading to FTS", async () => {
    await upsertMemory("k1", "the quick brown fox", [], undefined);
    setBindings(env.DB, vectorize, brokenEmbed);
    await expect(searchMemories("brown", 10)).rejects.toThrow(TypeError);
  });
});
