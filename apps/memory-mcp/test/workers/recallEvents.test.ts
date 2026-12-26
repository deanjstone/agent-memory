// memory-mcp#20: the recall log in D1 and the /api routes in front of it. Runs against
// simulated D1, and drives the Worker through app.fetch like api.test.ts does.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { setBindings, logRecallEvents, queryRecallEvents } from "../../src/services/d1.js";
import { RECALL_EVENT_RETENTION_DAYS } from "../../src/constants.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";

const TOKEN = "test-token";
const READ_TOKEN = "read-token";

function call(op: string, body: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request(`https://memory.test/api/${op}`, { method: "POST", headers, body: JSON.stringify(body) }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_READ_TOKEN: READ_TOKEN }),
    createExecutionContext()
  );
}

beforeEach(async () => {
  setBindings(env.DB, null, null);
  await env.DB.prepare("DELETE FROM recall_events").run();
});

describe("recall log service", () => {
  it("logs one event per memory with the session id and kind", async () => {
    await logRecallEvents([
      { memory_key: "a/one", session_id: "s1", kind: "recall" },
      { memory_key: "a/two", session_id: "s1", kind: "search_hit" },
    ]);
    const { results } = await env.DB.prepare("SELECT memory_key, session_id, kind, occurred_at FROM recall_events ORDER BY memory_key").all<{
      memory_key: string;
      session_id: string;
      kind: string;
      occurred_at: string;
    }>();
    expect(results.map((r) => [r.memory_key, r.session_id, r.kind])).toEqual([
      ["a/one", "s1", "recall"],
      ["a/two", "s1", "search_hit"],
    ]);
    expect(Number.isNaN(Date.parse(results[0].occurred_at))).toBe(false);
  });

  it("lowercases the memory key, as the store does", async () => {
    await logRecallEvents([{ memory_key: "A/One", session_id: "s1", kind: "recall" }]);
    expect((await queryRecallEvents({ memory_key: "a/one" })).map((u) => u.memory_key)).toEqual(["a/one"]);
  });

  it("logs nothing for an empty batch", async () => {
    await logRecallEvents([]);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM recall_events").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("answers 'sessions that used memory X'", async () => {
    await logRecallEvents([
      { memory_key: "x", session_id: "s1", kind: "recall" },
      { memory_key: "x", session_id: "s1", kind: "search_hit" },
      { memory_key: "x", session_id: "s2", kind: "first_prompt_list" },
      { memory_key: "y", session_id: "s3", kind: "recall" },
    ]);
    const usage = await queryRecallEvents({ memory_key: "x" });
    expect(usage.map((u) => [u.session_id, u.count]).sort()).toEqual([
      ["s1", 2],
      ["s2", 1],
    ]);
    const s1 = usage.find((u) => u.session_id === "s1");
    expect(s1?.kinds.slice().sort()).toEqual(["recall", "search_hit"]);
    expect(s1!.first_at <= s1!.last_at).toBe(true);
  });

  it("answers 'memories used in session Y'", async () => {
    await logRecallEvents([
      { memory_key: "x", session_id: "s1", kind: "recall" },
      { memory_key: "y", session_id: "s1", kind: "list" },
      { memory_key: "z", session_id: "s2", kind: "recall" },
    ]);
    const usage = await queryRecallEvents({ session_id: "s1" });
    expect(usage.map((u) => u.memory_key).sort()).toEqual(["x", "y"]);
  });

  it("filters by kind and since, and limits the groups returned", async () => {
    await logRecallEvents([
      { memory_key: "x", session_id: "s1", kind: "recall" },
      { memory_key: "y", session_id: "s1", kind: "list" },
      { memory_key: "z", session_id: "s1", kind: "list" },
    ]);
    expect((await queryRecallEvents({ kind: "recall" })).map((u) => u.memory_key)).toEqual(["x"]);
    expect(await queryRecallEvents({ since: "2999-01-01T00:00:00Z" })).toEqual([]);
    expect(await queryRecallEvents({ limit: 2 })).toHaveLength(2);
  });

  it("prunes events older than the retention window when it logs", async () => {
    const old = new Date(Date.now() - (RECALL_EVENT_RETENTION_DAYS + 1) * 86_400_000).toISOString();
    await env.DB.prepare("INSERT INTO recall_events (memory_key, session_id, kind, occurred_at) VALUES (?, ?, ?, ?)")
      .bind("old", "s0", "recall", old)
      .run();
    await logRecallEvents([{ memory_key: "new", session_id: "s1", kind: "recall" }]);
    expect((await queryRecallEvents({})).map((u) => u.memory_key)).toEqual(["new"]);
  });

  it("keeps an event after its memory is forgotten", async () => {
    await logRecallEvents([{ memory_key: "gone", session_id: "s1", kind: "recall" }]);
    expect(await queryRecallEvents({ memory_key: "gone" })).toHaveLength(1);
  });
});

describe("recall log routes", () => {
  it("POST /api/logRecallEvents stores events and POST /api/recallEvents reads them back", async () => {
    const logged = await call("logRecallEvents", {
      events: [{ memory_key: "k", session_id: "sess", kind: "first_prompt_list" }],
    });
    expect(logged.status).toBe(200);
    expect(await logged.json()).toEqual({ logged: 1 });

    const res = await call("recallEvents", { memory_key: "k" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usage: Array<{ session_id: string; count: number }> };
    expect(body.usage.map((u) => [u.session_id, u.count])).toEqual([["sess", 1]]);
  });

  it("rejects an unknown kind, a missing session id and an oversize batch with 400", async () => {
    const bad = [
      { events: [{ memory_key: "k", session_id: "s", kind: "peek" }] },
      { events: [{ memory_key: "k", session_id: "", kind: "recall" }] },
      { events: [{ memory_key: "", session_id: "s", kind: "recall" }] },
      { events: Array.from({ length: 101 }, () => ({ memory_key: "k", session_id: "s", kind: "recall" })) },
      { events: "nope" },
    ];
    for (const body of bad) expect((await call("logRecallEvents", body)).status).toBe(400);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM recall_events").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("rejects a bad query with 400", async () => {
    expect((await call("recallEvents", { kind: "peek" })).status).toBe(400);
    expect((await call("recallEvents", { limit: 0 })).status).toBe(400);
    expect((await call("recallEvents", { since: "not a date" })).status).toBe(400);
  });

  it("needs the full token: no token is 401, the read-only token is 403", async () => {
    expect((await call("logRecallEvents", { events: [] }, null)).status).toBe(401);
    expect((await call("logRecallEvents", { events: [] }, READ_TOKEN)).status).toBe(403);
    expect((await call("recallEvents", {}, READ_TOKEN)).status).toBe(403);
  });
});
