// argus#552: the mirror file name is lossy, so `reference-example` and
// `reference_example` derive one page (#376). memory_forget refuses to delete a
// shared page (#551); memory_remember must refuse to create the second key in
// the first place, before anything is stored or mirrored.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

type Seed = { key: string; type: MemoryType | null };

function fakeService(seeds: Seed[]) {
  const rows = new Map<string, Memory>();
  const row = (key: string, type: MemoryType | null, content = "old"): Memory => ({
    id: `id-${key}`,
    key,
    content,
    tags: [],
    type,
    created_at: "2026-10-09T00:00:00.000Z",
    updated_at: "2026-10-09T00:00:00.000Z",
    content_hash: null,
    applies_to: null,
  });
  for (const seed of seeds) rows.set(seed.key, row(seed.key, seed.type));
  const calls = { upserts: [] as string[], bulkReads: 0 };
  const service = {
    async upsertMemory(key: string, content: string, _tags: string[], type?: MemoryType) {
      calls.upserts.push(key);
      const stored = row(key.toLowerCase(), type ?? null, content);
      rows.set(stored.key, stored);
      return stored;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
    async getAllMemories() {
      calls.bulkReads += 1;
      return [...rows.values()];
    },
  } as MemoryService;
  return { service, calls, rows };
}

async function remember(service: MemoryService, args: Record<string, unknown>, writes: string[] = []) {
  const server = createServer({
    memoryService: service,
    source: "source:test",
    mirror: {
      write: async (opts) => {
        writes.push(opts.key);
        return { ok: true };
      },
      delete: async () => ({ ok: true }),
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  const result = await client.callTool({ name: "memory_remember", arguments: args });
  const text = (result.content as Array<{ text: string }>)[0].text;
  return { result, text };
}

describe("memory_remember mirror file name collisions", () => {
  it("rejects a new key whose mirror file another live key already derives, naming that key", async () => {
    const { service, calls, rows } = fakeService([{ key: "reference_example", type: "reference" }]);
    const writes: string[] = [];

    const { result, text } = await remember(
      service,
      { key: "reference-example", content: "second", type: "reference" },
      writes
    );

    expect(result.isError).toBe(true);
    expect(text).toMatch(/"reference_example"/);
    expect(text).toMatch(/reference_example\.md/);
    expect(calls.upserts).toEqual([]);
    expect(writes).toEqual([]);
    expect(rows.has("reference-example")).toBe(false);
  });

  it("catches a collision through the type prefix the slug already carries", async () => {
    const { service, calls } = fakeService([{ key: "fact_route_matcher", type: "fact" }]);

    const { result, text } = await remember(service, { key: "route-matcher", content: "x", type: "fact" });

    expect(result.isError).toBe(true);
    expect(text).toMatch(/"fact_route_matcher"/);
    expect(calls.upserts).toEqual([]);
  });

  it("allows a new key whose separators match another key's but whose type differs", async () => {
    const { service, calls } = fakeService([{ key: "example", type: "reference" }]);

    const { result } = await remember(service, { key: "example-notes", content: "x", type: "fact" });
    const other = await remember(service, { key: "Example_", content: "x", type: "fact" });

    expect(result.isError).toBeFalsy();
    expect(other.result.isError).toBeFalsy();
    expect(calls.upserts).toEqual(["example-notes", "Example_"]);
  });

  it("ignores an untyped live row, which has no mirror file", async () => {
    const { service, calls } = fakeService([{ key: "reference_example", type: null }]);

    const { result } = await remember(service, { key: "reference-example", content: "x", type: "reference" });

    expect(result.isError).toBeFalsy();
    expect(calls.upserts).toEqual(["reference-example"]);
  });

  it("still updates an existing key, even one already sharing a file with another key", async () => {
    const { service, calls } = fakeService([
      { key: "reference-example", type: "reference" },
      { key: "reference_example", type: "reference" },
    ]);

    const { result } = await remember(service, {
      key: "reference-example",
      content: "new body",
      type: "reference",
      reason: "correcting the link",
    });

    expect(result.isError).toBeFalsy();
    expect(calls.upserts).toEqual(["reference-example"]);
    expect(calls.bulkReads).toBe(0);
  });

  // A re-type moves the row to a new file name, so it is a new claim on that
  // name just as a new key is.
  it("rejects re-typing an existing key onto a file name another key already derives", async () => {
    const { service, calls } = fakeService([
      { key: "example", type: null },
      { key: "reference_example", type: "reference" },
    ]);

    const { result, text } = await remember(service, {
      key: "example",
      content: "x",
      type: "reference",
      reason: "now a reference",
    });

    expect(result.isError).toBe(true);
    expect(text).toMatch(/"reference_example"/);
    expect(calls.upserts).toEqual([]);
  });

  it("does not read the whole store for an untyped new key", async () => {
    const { service, calls } = fakeService([{ key: "reference_example", type: "reference" }]);

    const { result } = await remember(service, { key: "reference-example", content: "x" });

    expect(result.isError).toBeFalsy();
    expect(calls.bulkReads).toBe(0);
  });
});
