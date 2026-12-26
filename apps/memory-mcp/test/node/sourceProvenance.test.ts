// argus#377: the `source:` provenance tag is stamped by the server from its
// transport, never taken from the caller. A caller-supplied `source:` tag is
// rejected (it would be a forged provenance), an update keeps the row's
// original source, and the reconciler only ever stamps `source:unknown` on a
// row that genuinely has none.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { MEMORY_SOURCE_STDIO, MEMORY_SOURCE_WORKER_MCP } from "../../src/constants.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

function fakeService(existing: Array<{ key: string; tags: string[] }> = []) {
  const rows = new Map<string, Memory>();
  const upserts: Array<{ key: string; tags: string[] }> = [];
  const row = (key: string, content: string, tags: string[], type?: MemoryType | null): Memory => ({
    id: `id-${key}`,
    key,
    content,
    tags,
    type: type ?? null,
    created_at: "2026-10-08T00:00:00.000Z",
    updated_at: "2026-10-08T01:00:00.000Z",
    content_hash: null,
    applies_to: null,
  });
  for (const { key, tags } of existing) rows.set(key, row(key, "old", tags, "pattern"));
  const service = {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType) {
      upserts.push({ key, tags });
      const stored = row(key, content, tags, type);
      rows.set(key, stored);
      return stored;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
  } as MemoryService;
  return { service, upserts };
}

async function connect(service: MemoryService, source: string) {
  const server = createServer({ memoryService: service, source });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

describe("memory_remember source: provenance (argus#377)", () => {
  it("stamps the stdio transport's source on a new memory", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service, MEMORY_SOURCE_STDIO);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_new", content: "body", tags: ["homelab"] },
    });

    expect(result.isError).toBeFalsy();
    expect(MEMORY_SOURCE_STDIO).toBe("source:claude-code");
    expect(upserts[0].tags).toEqual(["homelab", "source:claude-code"]);
  });

  it("stamps the Worker /mcp transport's own source, not the stdio one", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service, MEMORY_SOURCE_WORKER_MCP);

    await client.callTool({ name: "memory_remember", arguments: { key: "fact_remote", content: "body" } });

    expect(MEMORY_SOURCE_WORKER_MCP).not.toBe(MEMORY_SOURCE_STDIO);
    expect(MEMORY_SOURCE_WORKER_MCP.startsWith("source:")).toBe(true);
    expect(upserts[0].tags).toEqual([MEMORY_SOURCE_WORKER_MCP]);
  });

  it("rejects a caller-supplied source: tag instead of storing a forged provenance", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service, MEMORY_SOURCE_STDIO);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_forged", content: "body", tags: ["source:vault-agent"] },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/set by the server/);
    expect(upserts).toHaveLength(0);
  });

  it("keeps the original source on an update made through another transport", async () => {
    const { service, upserts } = fakeService([{ key: "fact_old", tags: ["homelab", "source:vault-agent"] }]);
    const client = await connect(service, MEMORY_SOURCE_STDIO);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_old", content: "new body", tags: ["homelab"], reason: "corrected" },
    });

    expect(result.isError).toBeFalsy();
    expect(upserts[0].tags).toEqual(["homelab", "source:vault-agent"]);
  });

  it("keeps source:unknown on an update rather than guessing a creator after the fact", async () => {
    const { service, upserts } = fakeService([{ key: "fact_unknown", tags: ["source:unknown"] }]);
    const client = await connect(service, MEMORY_SOURCE_STDIO);

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_unknown", content: "new body", reason: "corrected" },
    });

    expect(upserts[0].tags).toEqual(["source:unknown"]);
  });

  it("stamps the transport's source on an update to a row that has none", async () => {
    const { service, upserts } = fakeService([{ key: "fact_untagged", tags: ["homelab"] }]);
    const client = await connect(service, MEMORY_SOURCE_STDIO);

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_untagged", content: "new body", tags: ["homelab"], reason: "corrected" },
    });

    expect(upserts[0].tags).toEqual(["homelab", "source:claude-code"]);
  });
});
