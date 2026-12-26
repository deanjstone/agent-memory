// memory-mcp#20: memory_recall, memory_search and memory_list log what they surfaced,
// with the session id, through the service's logRecallEvents. Never on the Worker's own
// /mcp (no session id there), and never at the cost of the tool result.
import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMemoryTools } from "../../src/tools/memory.js";
import type { Memory, MemoryService, RecallEventInput } from "../../src/types.js";

const row = (key: string): Memory => ({
  id: `id-${key}`,
  key,
  content: `body of ${key}`,
  tags: ["fact"],
  type: "fact",
  created_at: "2026-10-20T00:00:00.000Z",
  updated_at: "2026-10-20T00:00:00.000Z",
});

async function connect(opts: { sessionId?: () => string | undefined; logFails?: boolean } = {}) {
  const logged: RecallEventInput[][] = [];
  const unused = async () => {
    throw new Error("not used");
  };
  const rows = [row("a/one"), row("a/two")];
  const service = {
    upsertMemory: unused,
    stampSourceIfUnchanged: unused,
    repointMemoryContentIfUnchanged: unused,
    getMemoryByKey: async (key: string) => rows.find((r) => r.key === key) ?? null,
    searchMemories: async () => rows,
    listMemories: async () => rows,
    deleteMemory: unused,
    getAllMemories: unused,
    getTombstonedMemories: unused,
    queryRecallEvents: unused,
    logRecallEvents: async (events: RecallEventInput[]) => {
      if (opts.logFails) throw new Error("worker down");
      logged.push(events);
    },
  } as MemoryService;
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMemoryTools(server, { service, source: "source:test", sessionId: opts.sessionId });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, logged };
}

describe("recall logging from the tools", () => {
  it("memory_recall logs one recall event with the session id", async () => {
    const { client, logged } = await connect({ sessionId: () => "sess-1" });
    await client.callTool({ name: "memory_recall", arguments: { key: "a/one" } });
    await vi.waitFor(() => expect(logged).toEqual([[{ memory_key: "a/one", session_id: "sess-1", kind: "recall" }]]));
  });

  it("memory_recall of a missing key logs nothing", async () => {
    const { client, logged } = await connect({ sessionId: () => "sess-1" });
    await client.callTool({ name: "memory_recall", arguments: { key: "nope" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logged).toEqual([]);
  });

  it("memory_search logs a search_hit per returned memory", async () => {
    const { client, logged } = await connect({ sessionId: () => "sess-1" });
    await client.callTool({ name: "memory_search", arguments: { query: "anything" } });
    await vi.waitFor(() =>
      expect(logged).toEqual([
        [
          { memory_key: "a/one", session_id: "sess-1", kind: "search_hit" },
          { memory_key: "a/two", session_id: "sess-1", kind: "search_hit" },
        ],
      ])
    );
  });

  it("memory_list logs a list event per returned memory", async () => {
    const { client, logged } = await connect({ sessionId: () => "sess-1" });
    await client.callTool({ name: "memory_list", arguments: {} });
    await vi.waitFor(() => expect(logged[0]?.map((e) => e.kind)).toEqual(["list", "list"]));
  });

  it("logs nothing without a session id", async () => {
    for (const sessionId of [undefined, () => undefined, () => ""]) {
      const { client, logged } = await connect({ sessionId });
      await client.callTool({ name: "memory_recall", arguments: { key: "a/one" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(logged).toEqual([]);
    }
  });

  it("a failing log never fails the tool", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = await connect({ sessionId: () => "sess-1", logFails: true });
    const result = await client.callTool({ name: "memory_recall", arguments: { key: "a/one" } });
    expect(result.isError).toBeFalsy();
    await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    errors.mockRestore();
  });
});
