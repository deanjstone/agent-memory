// memory-mcp#120: a memory_remember whose body links to a name the store does not hold says so
// at once, in the reply. The write still goes through: the reconciler is what holds the page.
// Cairn rename phase 5: a wikilink is warned as no longer accepted, and held the same way.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryService, MemoryType, SearchResult } from "../../src/types.js";

function row(key: string, type: MemoryType | null, content = `Body of ${key}.`): Memory {
  return {
    id: `id-${key}`,
    key,
    content,
    tags: [],
    type,
    created_at: "2026-12-04T00:00:00.000Z",
    updated_at: "2026-12-04T00:00:00.000Z",
    content_hash: null,
    applies_to: null,
    topics: null,
  };
}

function fakeService(existing: Memory[]) {
  const rows = new Map(existing.map((m) => [m.key, m]));
  const searches: string[] = [];
  const service = {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[], topics?: string[]) {
      const stored: Memory = { ...row(key, type ?? null, content), tags, applies_to: appliesTo ?? null, topics: topics ?? null };
      rows.set(key, stored);
      return stored;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
    async getAllMemories(): Promise<Memory[]> {
      return [...rows.values()];
    },
    async searchMemories(query: string): Promise<SearchResult[]> {
      searches.push(query);
      return [];
    },
  } as MemoryService;
  return { service, searches };
}

async function connect(service: MemoryService): Promise<Client> {
  const server = createServer({
    memoryService: service,
    source: "source:test",
    mirror: {
      write: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

async function remember(client: Client, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name: "memory_remember", arguments: { tags: [], ...args } });
  return (result.content as Array<{ type: string; text: string }>)[0].text;
}

describe("memory_remember warns about a markdown link that names no memory (memory-mcp#120)", () => {
  it("names the dangling link and its body line in the reply, and still writes the memory", async () => {
    const { service } = fakeService([row("fact_known", "fact")]);
    const client = await connect(service);

    const text = await remember(client, {
      key: "pattern/new-thing",
      type: "pattern",
      content: "First line.\nRelies on [Missing](fact_missing.md) and [Known](fact_known.md).",
    });

    expect(text).toContain("Stored:");
    expect(text).toContain("[Missing](fact_missing.md)");
    expect(text).toContain("body line 2");
    expect(text).not.toContain("[Known](fact_known.md) (body line");
  });

  it("warns that a wikilink is no longer accepted, and still writes the memory", async () => {
    const { service } = fakeService([row("fact_known", "fact")]);
    const client = await connect(service);

    const text = await remember(client, {
      key: "pattern/old-form",
      type: "pattern",
      content: "First line.\nRelies on [[fact_known]].",
    });

    expect(text).toContain("Stored:");
    expect(text).toContain("[[fact_known]]");
    expect(text).toContain("body line 2");
    expect(text).toContain("no longer accepts wikilinks");
  });

  it("says nothing extra when every link names a memory in the store", async () => {
    const { service } = fakeService([row("fact_known", "fact")]);
    const client = await connect(service);

    const text = await remember(client, {
      key: "pattern/clean",
      type: "pattern",
      content: "Relies on [Known](fact_known.md).",
    });

    expect(text).toContain("Stored:");
    expect(text).not.toContain("names no memory");
    expect(text).not.toContain("no longer accepts wikilinks");
  });

  it("says nothing extra for a body with no link at all", async () => {
    const { service } = fakeService([]);
    const client = await connect(service);

    const text = await remember(client, { key: "pattern/plain", type: "pattern", content: "Plain body." });

    expect(text).not.toContain("names no memory");
  });
});
