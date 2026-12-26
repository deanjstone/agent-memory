// memory-mcp#114. A memory_search hit comes back with the memories it links to and the
// memories that link to it, resolved by the same markdown link resolver the graph uses, so a
// caller sees a hit's context in one call. Off by default: with neighbours 0 the result
// is unchanged.
import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMemoryTools } from "../../src/tools/memory.js";
import { hydrateNeighbours } from "../../src/utils/neighbours.js";
import type { Memory, MemoryService } from "../../src/types.js";

const row = (key: string, content: string): Memory => ({
  id: `id-${key}`,
  key,
  content,
  tags: ["fact"],
  type: "fact",
  created_at: "2026-10-20T00:00:00.000Z",
  updated_at: "2026-10-20T00:00:00.000Z",
});

// Hit A links to B and C. D links back to A. E names nothing in the store.
const HIT = row("fact/a", "Alpha hub.\nSee [fact/b](fact_b.md) and [the third](fact_c.md).");
const LINKED_B = row("fact/b", "Beta page");
const LINKED_C = row("fact/c", "Gamma page");
const BACKLINK_D = row("fact/d", "Delta cites [fact/a](fact_a.md) for context.");
const UNRELATED_E = row("fact/e", "Epsilon names [nothing/here](nothing_here.md) only.");
const WIKILINK_ROW = row("fact/w", "Uses [[fact/b]] only.");
const STORE = [HIT, LINKED_B, LINKED_C, BACKLINK_D, UNRELATED_E];

async function connect(rows: Memory[]): Promise<Client> {
  const unused = async () => {
    throw new Error("not used");
  };
  const service = {
    upsertMemory: unused,
    stampSourceIfUnchanged: unused,
    repointMemoryContentIfUnchanged: unused,
    getMemoryByKey: async (key: string) => rows.find((r) => r.key === key) ?? null,
    searchMemories: async () => rows.filter((r) => r.key === HIT.key),
    listMemories: unused,
    deleteMemory: unused,
    getAllMemories: async () => rows,
    getTombstonedMemories: unused,
    logRecallEvents: unused,
    queryRecallEvents: unused,
  } as MemoryService;
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMemoryTools(server, { service, source: "source:test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0].text;

describe("hydrateNeighbours", () => {
  it("returns the links a hit makes and the memories that link to it", () => {
    const hydrated = hydrateNeighbours([HIT], STORE, 5);

    expect(hydrated.get(HIT.key)).toEqual({
      linksTo: [
        { key: "fact/b", title: "Beta page" },
        { key: "fact/c", title: "Gamma page" },
      ],
      linkedFrom: [{ key: "fact/d", title: "Delta cites [fact/a](fact_a.md) for context." }],
    });
  });

  it("ignores wikilinks as links", () => {
    const hydrated = hydrateNeighbours([WIKILINK_ROW], [WIKILINK_ROW, LINKED_B], 5);

    expect(hydrated.get(WIKILINK_ROW.key)).toEqual({ linksTo: [], linkedFrom: [] });
  });

  it("caps each direction at the given count", () => {
    const hydrated = hydrateNeighbours([HIT], STORE, 1);

    expect(hydrated.get(HIT.key)?.linksTo.map((n) => n.key)).toEqual(["fact/b"]);
    expect(hydrated.get(HIT.key)?.linkedFrom.map((n) => n.key)).toEqual(["fact/d"]);
  });

  it("drops links that name nothing in the store and self-links", () => {
    const selfLinked = row("fact/s", "Loops to [itself](fact_s.md) and [b](fact_b.md).");
    const hydrated = hydrateNeighbours([selfLinked], [selfLinked, LINKED_B], 5);

    expect(hydrated.get(selfLinked.key)).toEqual({
      linksTo: [{ key: "fact/b", title: "Beta page" }],
      linkedFrom: [],
    });
  });

  it("returns no neighbours when the count is zero", () => {
    expect(hydrateNeighbours([HIT], STORE, 0).get(HIT.key)).toEqual({ linksTo: [], linkedFrom: [] });
  });
});

describe("memory_search neighbours", () => {
  it("is off by default: the result is the same as before the option existed", async () => {
    const plain = textOf(await (await connect(STORE)).callTool({ name: "memory_search", arguments: { query: "x" } }));
    const explicitZero = textOf(
      await (await connect(STORE)).callTool({ name: "memory_search", arguments: { query: "x", neighbours: 0 } })
    );

    expect(explicitZero).toBe(plain);
    expect(plain).not.toContain("Links to");
    expect(plain).not.toContain("Linked from");
  });

  it("with neighbours on, carries the linked and linking pages under the hit", async () => {
    const client = await connect(STORE);
    const result = await client.callTool({ name: "memory_search", arguments: { query: "x", neighbours: 5 } });
    const text = textOf(result);

    expect(text).toContain("Links to:\n- fact/b — Beta page\n- fact/c — Gamma page");
    expect(text).toContain("Linked from:\n- fact/d — Delta cites [fact/a](fact_a.md) for context.");
  });

  it("keeps structuredContent results raw and adds the neighbours beside them", async () => {
    const client = await connect(STORE);
    const result = await client.callTool({ name: "memory_search", arguments: { query: "x", neighbours: 1 } });
    const structured = result.structuredContent as { results: Memory[]; neighbours: Record<string, unknown> };

    expect(structured.results).toEqual([HIT]);
    expect(structured.neighbours).toEqual({
      "fact/a": {
        linksTo: [{ key: "fact/b", title: "Beta page" }],
        linkedFrom: [{ key: "fact/d", title: "Delta cites [fact/a](fact_a.md) for context." }],
      },
    });
  });

  it("rejects a count above the cap", async () => {
    const client = await connect(STORE);
    const outcome = await client
      .callTool({ name: "memory_search", arguments: { query: "x", neighbours: 99 } })
      .then((result) => result.isError === true, () => true);

    expect(outcome).toBe(true);
  });
});
