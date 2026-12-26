// GET /api/graph: the read-only memory graph the ops hub's Memory map draws.
// Same auth tiers as the rest of /api (argus#877), no writes, cached with an ETag.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";
import { resetGraphCache } from "../../src/services/graphCache.js";

const TOKEN = "test-token";
const READ_TOKEN = "test-read-token";

function get(token: string | null = TOKEN, headers: Record<string, string> = {}, vars: Partial<Env> = {}) {
  const init: Record<string, string> = { ...headers };
  if (token !== null) init.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request("https://memory.test/api/graph", { method: "GET", headers: init }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_READ_TOKEN: READ_TOKEN, ...vars }),
    createExecutionContext()
  );
}

async function seed(key: string, content: string, topics: string[], type: string | null = "fact") {
  await env.DB.prepare(
    "INSERT INTO memories (id, key, content, tags, type, created_at, updated_at, topics) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(
      crypto.randomUUID(),
      key.toLowerCase(),
      content,
      JSON.stringify(["a-tag"]),
      type,
      "2026-01-01T00:00:00Z",
      "2026-01-02T00:00:00Z",
      topics.length ? JSON.stringify(topics) : null
    )
    .run();
}

interface GraphBody {
  nodes: { id: string; topics: string[] }[];
  links: { source: string; target: string; kind: string }[];
  stats: { links: { unresolved: number }; topics: { cap: number } };
}

describe("GET /api/graph", () => {
  beforeEach(async () => {
    resetGraphCache();
    await env.DB.prepare("DELETE FROM memories").run();
  });

  describe("auth", () => {
    it("requires a token (401)", async () => {
      expect((await get(null)).status).toBe(401);
    });

    it("rejects a wrong token (401)", async () => {
      expect((await get("nope")).status).toBe(401);
    });

    it("fails closed with 503 when no token is configured", async () => {
      expect((await get(TOKEN, {}, { MCP_AUTH_TOKEN: "" })).status).toBe(503);
    });

    it("serves the full token and the read-only token", async () => {
      expect((await get(TOKEN)).status).toBe(200);
      expect((await get(READ_TOKEN)).status).toBe(200);
    });

    it("does not let an empty bearer through when the read secret is unset", async () => {
      expect((await get("", {}, { MCP_READ_TOKEN: undefined })).status).toBe(401);
    });
  });

  it("returns nodes, link edges, topic edges and the stats", async () => {
    await seed("a", "see [b](b.md) and [ghost](ghost.md)", ["homelab"]);
    await seed("b", "b", ["homelab"]);
    await seed("c", "c", ["homelab"]);
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as GraphBody;
    expect(body.nodes.map((n) => n.id).sort()).toEqual(["a", "b", "c"]);
    expect(body.links.filter((l) => l.kind === "link")).toEqual([{ source: "a", target: "b", kind: "link" }]);
    // a-b is already a link edge, so only a-c and b-c remain as topic edges.
    expect(body.links.filter((l) => l.kind === "topic")).toHaveLength(2);
    expect(body.stats.links.unresolved).toBe(1);
  });

  it("leaves out tombstoned memories", async () => {
    await seed("live", "x", []);
    await seed("gone", "x", []);
    await env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE key = ?").bind("2026-01-03T00:00:00Z", "gone").run();
    const body = (await (await get()).json()) as GraphBody;
    expect(body.nodes.map((n) => n.id)).toEqual(["live"]);
  });

  it("does not write to the store", async () => {
    await seed("a", "x", ["t"]);
    const before = await env.DB.prepare("SELECT key, updated_at, tags FROM memories").all();
    await get();
    const after = await env.DB.prepare("SELECT key, updated_at, tags FROM memories").all();
    expect(after.results).toEqual(before.results);
  });

  describe("caching", () => {
    it("sends an ETag and a short private cache lifetime", async () => {
      await seed("a", "x", []);
      const res = await get();
      expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]+"$/);
      expect(res.headers.get("cache-control")).toBe("private, max-age=60");
    });

    it("answers a matching If-None-Match with 304 and no body", async () => {
      await seed("a", "x", []);
      const etag = (await get()).headers.get("etag") as string;
      const res = await get(TOKEN, { "if-none-match": etag });
      expect(res.status).toBe(304);
      expect(await res.text()).toBe("");
    });

    it("serves the cached graph within the TTL, then rebuilds once the cache is reset", async () => {
      await seed("a", "x", []);
      expect(((await (await get()).json()) as GraphBody).nodes).toHaveLength(1);
      await seed("b", "x", []);
      expect(((await (await get()).json()) as GraphBody).nodes).toHaveLength(1);
      resetGraphCache();
      expect(((await (await get()).json()) as GraphBody).nodes).toHaveLength(2);
    });

    it("never serves one token tier's 401 from the cache", async () => {
      await seed("a", "x", []);
      await get();
      expect((await get("nope")).status).toBe(401);
    });
  });
});
