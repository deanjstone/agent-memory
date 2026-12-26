// context#214 (Decision 2, context#205): supersession was declined, so a memory
// that changes is still overwritten in place — but an UPDATE now has to say
// why, and the reason lands in the mirror commit where `git log` finds it.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

function fakeService(existingKeys: string[] = []): MemoryService {
  const rows = new Map<string, Memory>();
  for (const key of existingKeys) {
    rows.set(key, {
      id: `id-${key}`,
      key,
      content: "old",
      tags: [],
      type: "pattern",
      created_at: "2026-09-30T00:00:00.000Z",
      updated_at: "2026-09-30T00:00:00.000Z",
      content_hash: null,
      applies_to: null,
    });
  }
  return {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType) {
      const row: Memory = {
        id: `id-${key}`,
        key,
        content,
        tags,
        type: type ?? null,
        created_at: "2026-09-30T00:00:00.000Z",
        updated_at: "2026-09-30T01:00:00.000Z",
        content_hash: null,
        applies_to: null,
      };
      rows.set(key, row);
      return row;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
    async getAllMemories() {
      return [...rows.values()];
    },
  } as MemoryService;
}

async function connect(service: MemoryService, writes: { reason?: string }[] = []) {
  const server = createServer({
    memoryService: service,
    source: "source:test",
    mirror: {
      write: async (opts) => {
        writes.push({ reason: opts.reason });
        return { ok: true };
      },
      delete: async () => ({ ok: true }),
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

describe("memory_remember reason on update", () => {
  it("rejects an update to an existing memory that gives no reason", async () => {
    const client = await connect(fakeService(["feedback_existing"]));
    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "feedback_existing", content: "new body", type: "pattern" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/reason/);
  });

  it("does not write anything when an update is rejected", async () => {
    const service = fakeService(["feedback_existing"]);
    const writes: { reason?: string }[] = [];
    const client = await connect(service, writes);
    await client.callTool({
      name: "memory_remember",
      arguments: { key: "feedback_existing", content: "new body", type: "pattern" },
    });
    expect((await service.getMemoryByKey("feedback_existing"))?.content).toBe("old");
    expect(writes).toHaveLength(0);
  });

  it("accepts an update with a reason and passes it to the mirror", async () => {
    const writes: { reason?: string }[] = [];
    const client = await connect(fakeService(["feedback_existing"]), writes);
    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "feedback_existing",
        content: "new body",
        type: "pattern",
        reason: "the workaround stopped being needed",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(writes).toEqual([{ reason: "the workaround stopped being needed" }]);
  });

  it("treats a key differing only in case as the same existing memory", async () => {
    const client = await connect(fakeService(["feedback_existing"]));
    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "Feedback_Existing", content: "new body", type: "pattern" },
    });
    expect(result.isError).toBe(true);
  });

  it("does not require a reason to create a new memory", async () => {
    const client = await connect(fakeService());
    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "feedback_brand_new", content: "body", type: "pattern" },
    });
    expect(result.isError).toBeFalsy();
  });

  it("rejects a whitespace-only reason on an update", async () => {
    const client = await connect(fakeService(["feedback_existing"]));
    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "feedback_existing", content: "x", type: "pattern", reason: "   " },
    });
    expect(result.isError).toBe(true);
  });
});
