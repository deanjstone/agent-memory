// argus#1048: a memory's topics are a column of the store (migration 0007),
// written by memory_remember and the reindex, read by the memory graph, and
// back-filled from the vault's `topics:` frontmatter through /api/setMemoryTopics.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";
import { getMemoryByKey, setBindings, upsertMemory } from "../../src/services/d1.js";

const TOKEN = "test-token";
const READ_TOKEN = "test-read-token";

function post(op: string, body: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request(`https://memory.test/api/${op}`, { method: "POST", headers, body: JSON.stringify(body) }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_READ_TOKEN: READ_TOKEN }),
    createExecutionContext()
  );
}

describe("topics column", () => {
  beforeEach(async () => {
    setBindings(env.DB, null, null);
    await env.DB.prepare("DELETE FROM memories").run();
  });

  it("is null on a row that never stated topics", async () => {
    const m = await upsertMemory("t/none", "body", ["x"], "fact");
    expect(m.topics).toBeNull();
  });

  it("round-trips the topics an upsert states", async () => {
    await upsertMemory("t/some", "body", ["x"], "fact", undefined, ["homelab", "ci"]);
    expect((await getMemoryByKey("t/some"))?.topics).toEqual(["homelab", "ci"]);
  });

  it("keeps the stored topics when a later upsert omits them", async () => {
    await upsertMemory("t/keep", "one", ["x"], "fact", undefined, ["homelab"]);
    await upsertMemory("t/keep", "two", ["x"], "fact");
    expect((await getMemoryByKey("t/keep"))?.topics).toEqual(["homelab"]);
  });

  it("replaces the stored topics when a later upsert states new ones", async () => {
    await upsertMemory("t/swap", "one", ["x"], "fact", undefined, ["homelab"]);
    await upsertMemory("t/swap", "two", ["x"], "fact", undefined, ["ci"]);
    expect((await getMemoryByKey("t/swap"))?.topics).toEqual(["ci"]);
  });

  it("/api/upsertMemory forwards topics", async () => {
    const res = await post("upsertMemory", { key: "t/http", content: "b", tags: [], type: "fact", topics: ["wsl2"] });
    expect(res.status).toBe(200);
    expect((await getMemoryByKey("t/http"))?.topics).toEqual(["wsl2"]);
  });
});

describe("POST /api/setMemoryTopics", () => {
  beforeEach(async () => {
    setBindings(env.DB, null, null);
    await env.DB.prepare("DELETE FROM memories").run();
  });

  it("sets topics without touching the body, hash or updated_at", async () => {
    await upsertMemory("t/back", "body", ["x"], "fact");
    const before = await env.DB.prepare("SELECT content, content_hash, updated_at FROM memories WHERE key = 't/back'").first();
    const res = await post("setMemoryTopics", { key: "t/back", topics: ["homelab"] });
    expect(res.status).toBe(200);
    const after = await env.DB.prepare("SELECT content, content_hash, updated_at FROM memories WHERE key = 't/back'").first();
    expect(after).toEqual(before);
    expect((await getMemoryByKey("t/back"))?.topics).toEqual(["homelab"]);
  });

  it("is 404 for a key that is not in the store", async () => {
    expect((await post("setMemoryTopics", { key: "t/missing", topics: ["a"] })).status).toBe(404);
  });

  it("is refused for the read-only token (403) and without a token (401)", async () => {
    await upsertMemory("t/guard", "body", [], "fact");
    expect((await post("setMemoryTopics", { key: "t/guard", topics: ["a"] }, READ_TOKEN)).status).toBe(403);
    expect((await post("setMemoryTopics", { key: "t/guard", topics: ["a"] }, null)).status).toBe(401);
    expect((await getMemoryByKey("t/guard"))?.topics).toBeNull();
  });

  it.each([
    ["a bad slug", ["Not A Slug"]],
    ["too many topics", ["a", "b", "c", "d", "e", "f"]],
    ["an empty list", []],
    ["a non-list", "homelab"],
  ])("rejects %s (400) and writes nothing", async (_label, topics) => {
    await upsertMemory("t/bad", "body", [], "fact");
    expect((await post("setMemoryTopics", { key: "t/bad", topics })).status).toBe(400);
    expect((await getMemoryByKey("t/bad"))?.topics).toBeNull();
  });
});
