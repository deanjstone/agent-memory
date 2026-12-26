import { describe, expect, it } from "vitest";
import {
  buildFtsInsert,
  buildMemoriesInsert,
  buildRetireStale,
  listAllVectorIds,
  parseVectorListPage,
  planStaleRetirement,
  vectorLine,
  waitFor,
  wranglerEnv,
  type SourceMemoryRow,
} from "../../scripts/migrateToD1Plan.js";

function source(overrides: Partial<SourceMemoryRow> = {}): SourceMemoryRow {
  return {
    id: "id-1",
    key: "fact_example",
    content: "Don't lose the hash.",
    tags: ["fact", "argus"],
    type: "fact",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    content_hash: "abc123",
    applies_to: ["argus", "wsl2"],
    ...overrides,
  };
}

describe("buildMemoriesInsert", () => {
  it("copies content_hash and applies_to (JSON-encoded), and clears deleted_at", () => {
    const sql = buildMemoriesInsert([source()]);
    expect(sql).toContain(
      "INSERT OR REPLACE INTO memories (id, key, content, tags, type, created_at, updated_at, deleted_at, content_hash, applies_to)"
    );
    expect(sql).toContain(`'abc123'`);
    expect(sql).toContain(`'["argus","wsl2"]'`);
    expect(sql).toContain("'Don''t lose the hash.'");
  });

  it("writes NULL, not '[]', for a row with no stated scope and no hash", () => {
    const sql = buildMemoriesInsert([source({ applies_to: null, content_hash: null })]);
    expect(sql).toMatch(/NULL, NULL, NULL\);$/);
    expect(sql).not.toContain("'[]'");
  });
});

describe("buildFtsInsert", () => {
  it("indexes tags space-joined, the way services/d1.ts writeFts does", () => {
    const sql = buildFtsInsert([source()]);
    expect(sql).toContain("DELETE FROM memories_fts WHERE id = 'id-1';");
    expect(sql).toContain("'fact argus'");
  });
});

describe("planStaleRetirement", () => {
  const dest = [
    { id: "live", key: "k-live", content: "c" },
    { id: "tombstoned-in-source", key: "k-t", content: "ct" },
    { id: "gone-from-source", key: "k-g", content: "cg" },
  ];

  it("retires only destination rows whose id is not live in the source", () => {
    const plan = planStaleRetirement(
      dest,
      new Set(["live"]),
      new Map([["tombstoned-in-source", "2026-03-01T00:00:00Z"]]),
      "2026-10-20T00:00:00Z"
    );
    expect(plan).toEqual([
      { id: "tombstoned-in-source", key: "k-t", content: "ct", deletedAt: "2026-03-01T00:00:00Z" },
      { id: "gone-from-source", key: "k-g", content: "cg", deletedAt: "2026-10-20T00:00:00Z" },
    ]);
  });

  it("retires nothing when every destination row is live in the source", () => {
    expect(planStaleRetirement(dest, new Set(dest.map((d) => d.id)), new Map(), "now")).toEqual([]);
  });
});

describe("buildRetireStale", () => {
  it("soft-deletes by id, only rows still live, preserving the source's deleted_at", () => {
    const sql = buildRetireStale([{ id: "x'1", key: "k", content: "c", deletedAt: "2026-03-01T00:00:00Z" }]);
    expect(sql).toBe(
      "UPDATE memories SET deleted_at = '2026-03-01T00:00:00Z' WHERE id = 'x''1' AND deleted_at IS NULL;"
    );
  });
});

describe("vectorLine", () => {
  it("carries the deleted flag the Worker filters on", () => {
    expect(JSON.parse(vectorLine("a", [0.1, 0.2], true))).toEqual({
      id: "a",
      values: [0.1, 0.2],
      metadata: { deleted: true },
    });
    expect(JSON.parse(vectorLine("b", [0.3], false)).metadata).toEqual({ deleted: false });
  });
});

describe("parseVectorListPage", () => {
  it("reads wrangler list-vectors --json's object envelope, not a bare array", () => {
    const stdout = JSON.stringify({
      count: 2,
      totalCount: 3,
      isTruncated: true,
      nextCursor: "cur-2",
      vectors: [{ id: "a" }, { id: "b" }],
    });
    expect(parseVectorListPage(stdout)).toEqual({ ids: ["a", "b"], nextCursor: "cur-2" });
  });

  it("returns no cursor on the last page", () => {
    const stdout = JSON.stringify({ count: 0, totalCount: 0, isTruncated: false, vectors: [] });
    expect(parseVectorListPage(stdout)).toEqual({ ids: [], nextCursor: null });
  });

  it("throws on an unexpected envelope rather than reporting zero vectors", () => {
    expect(() => parseVectorListPage("[]")).toThrow(/vectors/);
    expect(() => parseVectorListPage("✘ [ERROR] not found")).toThrow(/non-JSON/);
  });

  it("throws when wrangler says truncated but gives no cursor", () => {
    expect(() => parseVectorListPage(JSON.stringify({ isTruncated: true, vectors: [{ id: "a" }] }))).toThrow(
      /cursor/
    );
  });
});

describe("listAllVectorIds", () => {
  it("follows the cursor across every page", async () => {
    const pages: Record<string, { ids: string[]; nextCursor: string | null }> = {
      "": { ids: ["a", "b"], nextCursor: "c1" },
      c1: { ids: ["c"], nextCursor: "c2" },
      c2: { ids: ["d"], nextCursor: null },
    };
    const seen: (string | null)[] = [];
    const ids = await listAllVectorIds(async (cursor) => {
      seen.push(cursor);
      return pages[cursor ?? ""]!;
    });
    expect([...ids].sort()).toEqual(["a", "b", "c", "d"]);
    expect(seen).toEqual([null, "c1", "c2"]);
  });
});

describe("waitFor", () => {
  it("returns as soon as the check passes", async () => {
    let calls = 0;
    const result = await waitFor(async () => ++calls >= 3, { attempts: 5, delayMs: 0 });
    expect(result).toBe(true);
    expect(calls).toBe(3);
  });

  it("gives up after the attempt budget and reports false", async () => {
    let calls = 0;
    const result = await waitFor(async () => (calls++, false), { attempts: 4, delayMs: 0 });
    expect(result).toBe(false);
    expect(calls).toBe(4);
  });
});

describe("wranglerEnv", () => {
  it("drops CLOUDFLARE_API_TOKEN so wrangler uses its OAuth session, not the Workers-AI-only token", () => {
    const env = wranglerEnv({ CLOUDFLARE_API_TOKEN: "ai-only", CLOUDFLARE_ACCOUNT_ID: "acct", PATH: "/bin" });
    expect(env).toEqual({ CLOUDFLARE_ACCOUNT_ID: "acct", PATH: "/bin" });
    expect("CLOUDFLARE_API_TOKEN" in env).toBe(false);
  });
});
