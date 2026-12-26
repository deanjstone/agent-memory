// Contract tests for the Worker's /api/* data plane — the surface
// services/httpMemoryService.ts talks to. Runs against real (simulated) D1.
//
// The app is invoked directly rather than via SELF so each test can vary
// MCP_AUTH_TOKEN, which is what the auth behaviour here turns on. Vectorize and
// Workers AI are absent from wrangler.test.jsonc by design (see its header), so
// these cover the routes whose behaviour doesn't depend on them: auth, the
// 404-vs-200 mapping, and the read paths.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";

const TOKEN = "test-token";

function post(op: string, body: unknown, token: string | null = TOKEN, vars: Partial<Env> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request(`https://memory.test/api/${op}`, { method: "POST", headers, body: JSON.stringify(body) }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, ...vars }),
    createExecutionContext()
  );
}

async function seed(key: string, content: string, type: string | null = null) {
  await env.DB.prepare(
    "INSERT INTO memories (id, key, content, tags, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(crypto.randomUUID(), key.toLowerCase(), content, JSON.stringify(["t"]), type, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
    .run();
}

describe("Worker /api data plane", () => {
  // wrangler.test.jsonc has no VECTORIZE or AI binding, so every route here
  // runs the Worker's no-vector-bindings path. #342 is the record of what that
  // used to look like: the Worker handed services/d1.ts an adapter wrapped
  // around `undefined`, and each delete logged a TypeError that no assertion
  // ever saw. Failing the suite on unexpected console.error output is what
  // makes a repeat visible here rather than in a timeout somewhere else.
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM memories").run();
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    const calls = errors.mock.calls;
    errors.mockRestore();
    expect(calls).toEqual([]);
  });

  describe("auth", () => {
    it("rejects a missing token with 401", async () => {
      const res = await post("getMemoryByKey", { key: "k" }, null);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    });

    it("rejects a wrong token with 401", async () => {
      const res = await post("getMemoryByKey", { key: "k" }, "not-the-token");
      expect(res.status).toBe(401);
    });

    // Deliberate divergence from /mcp, which serves unauthenticated when no
    // token is configured. A data plane that can delete memories fails closed.
    it("fails closed with 503 when no token is configured at all", async () => {
      const res = await post("getMemoryByKey", { key: "k" }, TOKEN, { MCP_AUTH_TOKEN: "" });
      expect(res.status).toBe(503);
      expect((await res.json() as { error: string }).error).toMatch(/not configured/i);
    });
  });

  // argus#877: a second, read-only credential for browser clients, which keep
  // their token in localStorage. It reaches listMemories, searchMemories and
  // getMemoryByKey (argus#1049) and nothing else; MCP_AUTH_TOKEN keeps every route.
  describe("read-only token (MCP_READ_TOKEN)", () => {
    const READ_TOKEN = "test-read-token";
    const readVars = { MCP_READ_TOKEN: READ_TOKEN };

    it("lists with the read token", async () => {
      await seed("r/one", "1");
      const res = await post("listMemories", {}, READ_TOKEN, readVars);
      expect(res.status).toBe(200);
      expect((await res.json() as unknown[]).length).toBe(1);
    });

    it("searches with the read token", async () => {
      await seed("r/search", "findable words");
      const res = await post("searchMemories", { query: "findable" }, READ_TOKEN, readVars);
      expect(res.status).toBe(200);
    });

    // argus#1049: the Memory map's side panel reads one memory's body through the hub.
    it("reads one memory by key with the read token, and 404s an unknown key", async () => {
      await seed("r/one", "the body");
      const res = await post("getMemoryByKey", { key: "r/one" }, READ_TOKEN, readVars);
      expect(res.status).toBe(200);
      expect((await res.json() as { content: string }).content).toBe("the body");
      expect((await post("getMemoryByKey", { key: "r/none" }, READ_TOKEN, readVars)).status).toBe(404);
    });

    it.each([
      ["upsertMemory", { key: "r/new", content: "x" }],
      ["stampSourceIfUnchanged", { key: "r/one", expectedUpdatedAt: "2026-01-01T00:00:00Z", tags: ["source:unknown"] }],
      ["repointMemoryContentIfUnchanged", { key: "r/one", expectedUpdatedAt: "2026-01-01T00:00:00Z", content: "x" }],
      ["deleteMemory", { key: "r/one" }],
      ["getAllMemories", {}],
      ["getTombstonedMemories", {}],
    ])("refuses %s with the read token (403)", async (op, body) => {
      await seed("r/one", "1");
      const res = await post(op, body, READ_TOKEN, readVars);
      expect(res.status).toBe(403);
      const rows = await env.DB.prepare("SELECT key FROM memories WHERE deleted_at IS NULL").all();
      expect(rows.results.map((r) => (r as { key: string }).key)).toEqual(["r/one"]);
    });

    it("leaves the full token able to write and delete", async () => {
      const up = await post("upsertMemory", { key: "r/full", content: "x" }, TOKEN, readVars);
      expect(up.status).toBe(200);
      const del = await post("deleteMemory", { key: "r/full" }, TOKEN, readVars);
      expect(del.status).toBe(200);
    });

    it("rejects a wrong token with 401 when a read token is configured", async () => {
      const res = await post("listMemories", {}, "nope", readVars);
      expect(res.status).toBe(401);
    });

    it.each([["unset", undefined], ["empty", ""]])(
      "fails closed when the read secret is %s: an empty bearer is not accepted",
      async (_label, value) => {
        const vars = { MCP_READ_TOKEN: value };
        for (const token of ["", "undefined"]) {
          const res = await post("listMemories", {}, token, vars);
          expect(res.status).toBe(401);
        }
      }
    );

    it("refuses the read token when the read secret is unset", async () => {
      const res = await post("listMemories", {}, READ_TOKEN, { MCP_READ_TOKEN: undefined });
      expect(res.status).toBe(401);
    });

    it("still 503s everything when MCP_AUTH_TOKEN is unset, read token included", async () => {
      const res = await post("listMemories", {}, READ_TOKEN, { ...readVars, MCP_AUTH_TOKEN: "" });
      expect(res.status).toBe(503);
    });

    it("does not open /mcp to the read token", async () => {
      const res = await app.fetch(
        new Request("https://memory.test/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${READ_TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        workerEnv({ MCP_AUTH_TOKEN: TOKEN, ...readVars }),
        createExecutionContext()
      );
      expect(res.status).toBe(401);
    });
  });

  describe("absent memories map to 404", () => {
    it("getMemoryByKey", async () => {
      const res = await post("getMemoryByKey", { key: "nope" });
      expect(res.status).toBe(404);
    });

    it("deleteMemory", async () => {
      const res = await post("deleteMemory", { key: "nope" });
      expect(res.status).toBe(404);
    });
  });

  describe("reconciler provenance compare-and-stamp", () => {
    it("adds provenance only when the row still matches the snapshot timestamp", async () => {
      await seed("race/key", "current body");
      const res = await post("stampSourceIfUnchanged", {
        key: "race/key",
        expectedUpdatedAt: "2026-01-01T00:00:00Z",
        tags: ["t", "source:unknown"],
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ content: "current body", tags: ["t", "source:unknown"] });
    });

    it("returns 404 without changing a row that advanced after the snapshot", async () => {
      await seed("race/key", "older body");
      await env.DB.prepare("UPDATE memories SET content = ?, updated_at = ? WHERE key = ?")
        .bind("newer body", "2026-12-04T06:44:49.000Z", "race/key")
        .run();

      const res = await post("stampSourceIfUnchanged", {
        key: "race/key",
        expectedUpdatedAt: "2026-01-01T00:00:00Z",
        tags: ["t", "source:unknown"],
      });

      expect(res.status).toBe(404);
      const row = await env.DB.prepare("SELECT content, tags FROM memories WHERE key = ?").bind("race/key").first<{
        content: string;
        tags: string;
      }>();
      expect(row?.content).toBe("newer body");
      expect(JSON.parse(row?.tags ?? "[]")).toEqual(["t"]);
    });
  });

  describe("store repoint compare-and-set", () => {
    const UPDATED_AT = "2026-01-01T00:00:00Z";

    it("rewrites the content and its hash only while updated_at still matches, and keeps type, tags, topics and lifecycle", async () => {
      await env.DB.prepare(
        "INSERT INTO memories (id, key, content, tags, type, created_at, updated_at, topics, status, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(crypto.randomUUID(), "repoint/one", "see [[x]]", JSON.stringify(["t", "keep"]), "fact", UPDATED_AT, UPDATED_AT, JSON.stringify(["workflow"]), "superseded", "repoint/two")
        .run();

      const res = await post("repointMemoryContentIfUnchanged", {
        key: "repoint/one",
        expectedUpdatedAt: UPDATED_AT,
        content: "see [x](x.md)",
      });

      expect(res.status).toBe(200);
      const row = await env.DB.prepare(
        "SELECT content, content_hash, type, tags, topics, status, superseded_by, updated_at FROM memories WHERE key = ?"
      )
        .bind("repoint/one")
        .first<{ content: string; content_hash: string; type: string; tags: string; topics: string; status: string; superseded_by: string; updated_at: string }>();
      expect(row?.content).toBe("see [x](x.md)");
      expect(row?.content_hash).toBe(await hashMemoryBody("see [x](x.md)"));
      expect(row?.type).toBe("fact");
      expect(JSON.parse(row?.tags ?? "[]")).toEqual(["t", "keep"]);
      expect(JSON.parse(row?.topics ?? "[]")).toEqual(["workflow"]);
      expect(row?.status).toBe("superseded");
      expect(row?.superseded_by).toBe("repoint/two");
      expect(row?.updated_at).not.toBe(UPDATED_AT);
    });

    it("returns 404 and changes nothing when the row moved on after it was read", async () => {
      await seed("repoint/moved", "newer body");
      await env.DB.prepare("UPDATE memories SET updated_at = ? WHERE key = ?")
        .bind("2026-12-04T06:44:49.000Z", "repoint/moved")
        .run();

      const res = await post("repointMemoryContentIfUnchanged", {
        key: "repoint/moved",
        expectedUpdatedAt: UPDATED_AT,
        content: "rewritten",
      });

      expect(res.status).toBe(404);
      const row = await env.DB.prepare("SELECT content FROM memories WHERE key = ?").bind("repoint/moved").first<{ content: string }>();
      expect(row?.content).toBe("newer body");
    });

    it("returns 404 for an absent key", async () => {
      const res = await post("repointMemoryContentIfUnchanged", { key: "repoint/none", expectedUpdatedAt: UPDATED_AT, content: "x" });
      expect(res.status).toBe(404);
    });

    it("rejects a body without a string content", async () => {
      await seed("repoint/bad", "body");
      const res = await post("repointMemoryContentIfUnchanged", { key: "repoint/bad", expectedUpdatedAt: UPDATED_AT });
      expect(res.status).toBe(400);
    });
  });

  describe("reads", () => {
    it("getMemoryByKey returns the row for a present key", async () => {
      await seed("test/present", "hello");
      const res = await post("getMemoryByKey", { key: "test/present" });
      expect(res.status).toBe(200);
      const body = await res.json() as { key: string; content: string; tags: string[] };
      expect(body.key).toBe("test/present");
      expect(body.content).toBe("hello");
      expect(body.tags).toEqual(["t"]);
    });

    it("getMemoryByKey is case-insensitive on the key, as documented", async () => {
      await seed("test/case", "x");
      const res = await post("getMemoryByKey", { key: "TEST/CASE" });
      expect(res.status).toBe(200);
    });

    it("listMemories returns rows and honours its limit", async () => {
      await seed("a/one", "1");
      await seed("a/two", "2");
      const all = await post("listMemories", {});
      expect((await all.json() as unknown[]).length).toBe(2);

      const limited = await post("listMemories", { limit: 1 });
      expect((await limited.json() as unknown[]).length).toBe(1);
    });

    // The reason this data plane exists: memory_list caps at MAX_SEARCH_LIMIT
    // (50), so getAllMemories' larger limit could never round-trip through the
    // MCP tool surface.
    it("getAllMemories accepts a limit far above the MCP tool cap", async () => {
      await seed("b/one", "1");
      const res = await post("getAllMemories", { limit: 1000 });
      expect(res.status).toBe(200);
      expect((await res.json() as unknown[]).length).toBe(1);
    });
  });

  describe("deletes", () => {
    // deleteMemory's {key, type} is the other thing the MCP tool surface loses:
    // memory_forget returns text only, and the CONTEXT mirror needs `type` to
    // know which file to remove.
    it("returns key and type so the caller can clean up the disk mirror", async () => {
      await seed("test/typed", "x", "pattern");
      const res = await post("deleteMemory", { key: "test/typed" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ key: "test/typed", type: "pattern" });
    });

    it("soft-deletes, so a second delete is a 404", async () => {
      await seed("test/twice", "x");
      expect((await post("deleteMemory", { key: "test/twice" })).status).toBe(200);
      expect((await post("deleteMemory", { key: "test/twice" })).status).toBe(404);
    });
  });
});
