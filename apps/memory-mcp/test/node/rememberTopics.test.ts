// context#316 / ADR-009: memory_remember's `topic` is free-form slugs, one or a
// list. A single string is what every pre-cutover caller sends and must keep
// working; the mirror receives a normalised list.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

function fakeService(stored: { topics?: string[] }[] = []): MemoryService {
  const rows = new Map<string, Memory>();
  return {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, _appliesTo?: string[], topics?: string[]) {
      stored.push({ topics });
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

async function connect(writes: { topics?: string[] }[], stored: { topics?: string[] }[] = []) {
  const server = createServer({
    memoryService: fakeService(stored),
    source: "source:test",
    mirror: {
      write: async (opts) => {
        writes.push({ topics: opts.topics });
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

const remember = (client: Client, topic?: unknown) => {
  // An absent topic is not a null one: the argument is left out, never sent as undefined.
  const args: Record<string, unknown> = { key: "topics/probe", content: "Body.", type: "fact" };
  if (topic !== undefined) args.topic = topic;
  return client.callTool({ name: "memory_remember", arguments: args });
};

describe("memory_remember topic", () => {
  it("accepts a single slug, as every caller did before the cutover, and passes it as a list", async () => {
    const writes: { topics?: string[] }[] = [];
    const result = await remember(await connect(writes), "homelab");
    expect(result.isError).toBeFalsy();
    expect(writes).toEqual([{ topics: ["homelab"] }]);
  });

  it("accepts a list of free-form slugs, lowercased and de-duplicated", async () => {
    const writes: { topics?: string[] }[] = [];
    const result = await remember(await connect(writes), ["CI-Runners", "homelab", "ci-runners"]);
    expect(result.isError).toBeFalsy();
    expect(writes).toEqual([{ topics: ["ci-runners", "homelab"] }]);
  });

  it("passes no topics when the caller gives none", async () => {
    const writes: { topics?: string[] }[] = [];
    await remember(await connect(writes));
    expect(writes).toEqual([{ topics: undefined }]);
  });

  it.each([
    ["spaces", "Home Lab"],
    ["underscores", "ci_runners"],
    ["a leading hyphen", "-homelab"],
    ["an empty slug", ""],
    ["more than five topics", ["a", "b", "c", "d", "e", "f"]],
    ["an empty list", []],
  ])("rejects %s", async (_label, topic) => {
    const writes: { topics?: string[] }[] = [];
    const result = await remember(await connect(writes), topic);
    expect(result.isError).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe("memory_remember topic reaches the store (argus#1048)", () => {
  it("stores the normalised topics on the row as well as in the mirror", async () => {
    const stored: { topics?: string[] }[] = [];
    await remember(await connect([], stored), ["HomeLab", "ci", "homelab"]);
    expect(stored).toEqual([{ topics: ["homelab", "ci"] }]);
  });

  it("states no topics to the store when the caller gave none, so the stored ones are kept", async () => {
    const stored: { topics?: string[] }[] = [];
    await remember(await connect([], stored));
    expect(stored).toEqual([{ topics: undefined }]);
  });
});
