// memory-mcp#9: MCP_WRITE_TOKEN is a third bearer for /mcp that may call
// memory_remember and nothing else, so a leak on a capture host (quick-capture)
// cannot read, search, list or delete the store. Every case goes through the real
// route against simulated D1.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";
import { MEMORY_SOURCE_WORKER_MCP } from "../../src/constants.js";

const TOKEN = "test-token";
const READ_TOKEN = "test-read-token";
const WRITE_TOKEN = "test-write-token";

function rpc(body: unknown, bearer: string | null, vars: Partial<Env> = {}) {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
  if (bearer !== null) headers.set("authorization", `Bearer ${bearer}`);
  return app.fetch(
    new Request("https://memory.test/mcp", { method: "POST", headers, body: JSON.stringify(body) }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_READ_TOKEN: READ_TOKEN, MCP_WRITE_TOKEN: WRITE_TOKEN, ...vars }),
    createExecutionContext()
  );
}

const callTool = (name: string, args: Record<string, unknown>, bearer: string | null, vars: Partial<Env> = {}) =>
  rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, bearer, vars);

async function count(key: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE key = ? AND deleted_at IS NULL").bind(key).first<{ n: number }>();
  return row?.n ?? 0;
}

describe("MCP_WRITE_TOKEN on /mcp (memory-mcp#9)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM memories").run();
  });

  describe("what the write token may do", () => {
    it("stores a memory through memory_remember", async () => {
      const res = await callTool("memory_remember", { key: "fact_captured", content: "from the capture host", tags: ["capture"] }, WRITE_TOKEN);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { result?: { isError?: boolean } };
      expect(body.result?.isError).toBeFalsy();
      expect(await count("fact_captured")).toBe(1);
    });

    it("keeps the Worker's source: provenance on what it writes", async () => {
      await callTool("memory_remember", { key: "fact_provenance", content: "body", tags: ["capture"] }, WRITE_TOKEN);

      const row = await env.DB.prepare("SELECT tags FROM memories WHERE key = ?").bind("fact_provenance").first<{ tags: string }>();
      expect(JSON.parse(row?.tags ?? "[]")).toContain(MEMORY_SOURCE_WORKER_MCP);
    });

    it("completes the MCP handshake and lists tools", async () => {
      const init = await rpc(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
        WRITE_TOKEN
      );
      expect(init.status).toBe(200);
      expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, WRITE_TOKEN)).status).toBeLessThan(300);
      expect((await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, WRITE_TOKEN)).status).toBe(200);
    });
  });

  describe("what the write token may not do", () => {
    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM memories").run();
      const seed = await callTool("memory_remember", { key: "fact_seeded", content: "findable seeded body", tags: ["capture"] }, TOKEN);
      expect(seed.status).toBe(200);
    });

    it.each([
      ["recall", "memory_recall", { key: "fact_seeded" }],
      ["search", "memory_search", { query: "findable" }],
      ["list", "memory_list", {}],
      ["snapshot", "memory_snapshot", {}],
    ])("refuses %s with 403", async (_label, tool, args) => {
      const res = await callTool(tool, args, WRITE_TOKEN);

      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).not.toContain("findable seeded body");
    });

    it("refuses forget with 403 and deletes nothing", async () => {
      const res = await callTool("memory_forget", { key: "fact_seeded" }, WRITE_TOKEN);

      expect(res.status).toBe(403);
      expect(await count("fact_seeded")).toBe(1);
    });

    it("refuses a tool that does not exist", async () => {
      expect((await callTool("memory_nothing", {}, WRITE_TOKEN)).status).toBe(403);
    });

    it("refuses other MCP methods", async () => {
      expect((await rpc({ jsonrpc: "2.0", id: 3, method: "resources/list" }, WRITE_TOKEN)).status).toBe(403);
    });

    it("refuses a batch that hides a forbidden call beside memory_remember", async () => {
      const res = await rpc(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_remember", arguments: { key: "fact_batch", content: "x" } } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_forget", arguments: { key: "fact_seeded" } } },
        ],
        WRITE_TOKEN
      );

      expect(res.status).toBe(403);
      expect(await count("fact_seeded")).toBe(1);
      expect(await count("fact_batch")).toBe(0);
    });

    it("refuses a body that is not JSON", async () => {
      const res = await app.fetch(
        new Request("https://memory.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${WRITE_TOKEN}` },
          body: "not json",
        }),
        workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_WRITE_TOKEN: WRITE_TOKEN }),
        createExecutionContext()
      );

      expect(res.status).toBe(403);
    });

    it("does not open the /api data plane", async () => {
      const res = await app.fetch(
        new Request("https://memory.test/api/listMemories", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${WRITE_TOKEN}` },
          body: "{}",
        }),
        workerEnv({ MCP_AUTH_TOKEN: TOKEN, MCP_WRITE_TOKEN: WRITE_TOKEN }),
        createExecutionContext()
      );

      expect(res.status).toBe(401);
    });
  });

  describe("the other tokens behave as before", () => {
    beforeEach(async () => {
      await env.DB.prepare("DELETE FROM memories").run();
    });

    it("lets the full token remember, list and forget", async () => {
      expect((await callTool("memory_remember", { key: "fact_full", content: "body" }, TOKEN)).status).toBe(200);
      const listed = (await (await callTool("memory_list", {}, TOKEN)).json()) as { result?: { isError?: boolean } };
      expect(listed.result?.isError).toBeFalsy();
      expect((await callTool("memory_forget", { key: "fact_full" }, TOKEN)).status).toBe(200);
      expect(await count("fact_full")).toBe(0);
    });

    it("still refuses the read token on /mcp", async () => {
      expect((await callTool("memory_remember", { key: "fact_read", content: "body" }, READ_TOKEN)).status).toBe(401);
      expect(await count("fact_read")).toBe(0);
    });

    it("still refuses a missing or wrong bearer", async () => {
      expect((await callTool("memory_remember", { key: "fact_anon", content: "body" }, null)).status).toBe(401);
      expect((await callTool("memory_remember", { key: "fact_wrong", content: "body" }, "nope")).status).toBe(401);
      expect(await count("fact_anon")).toBe(0);
    });
  });

  describe("when the write token is not provisioned", () => {
    it.each([
      ["unset", undefined],
      ["empty", ""],
    ])("%s: no bearer matches it", async (_label, value) => {
      const vars = { MCP_WRITE_TOKEN: value };

      expect((await callTool("memory_remember", { key: "fact_off", content: "body" }, WRITE_TOKEN, vars)).status).toBe(401);
      expect((await callTool("memory_remember", { key: "fact_off", content: "body" }, "", vars)).status).toBe(401);
      expect(await count("fact_off")).toBe(0);
    });

    it("with MCP_AUTH_TOKEN unset /mcp still fails closed with 503, write token or not", async () => {
      const res = await callTool("memory_remember", { key: "fact_503", content: "body" }, WRITE_TOKEN, { MCP_AUTH_TOKEN: undefined });

      expect(res.status).toBe(503);
      expect(await count("fact_503")).toBe(0);
    });

    it("a write token equal to the full token gives the full token's access", async () => {
      const vars = { MCP_WRITE_TOKEN: TOKEN };

      expect((await callTool("memory_list", {}, TOKEN, vars)).status).toBe(200);
    });
  });
});
