// memory-mcp#7 (decision in memory-mcp#1): a preference written with `applies_to`
// is a standing owner rule, and a memory alone never reaches a session's loaded
// instructions. memory_remember tells the writer to promote it and tags the row
// `promotion-pending` so an ignored hint stays findable. The writer clears the tag
// with an ordinary update (a `reason`, tags without it) once the instruction change
// has landed.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { PROMOTION_PENDING_TAG } from "../../src/constants.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

const SOURCE = "source:test";

function row(key: string, type: MemoryType | null, tags: string[], appliesTo: string[] | null): Memory {
  return {
    id: `id-${key}`,
    key,
    content: "old",
    tags,
    type,
    created_at: "2026-11-15T00:00:00.000Z",
    updated_at: "2026-11-15T00:00:00.000Z",
    content_hash: null,
    applies_to: appliesTo,
  };
}

// Like the real data layers: an upsert that omits `type` or `applies_to` keeps
// the stored value.
function fakeService(existing: Memory[] = []) {
  const rows = new Map(existing.map((m) => [m.key, m]));
  const upserts: Array<{ key: string; tags: string[] }> = [];
  const service = {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[]) {
      upserts.push({ key, tags });
      const before = rows.get(key);
      const stored: Memory = {
        ...row(key, type ?? before?.type ?? null, tags, appliesTo ?? before?.applies_to ?? null),
        content,
      };
      rows.set(key, stored);
      return stored;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
    async getAllMemories() {
      return [...rows.values()];
    },
  } as MemoryService;
  return { service, upserts };
}

async function connect(service: MemoryService, mirrorWrites: Array<Record<string, unknown>> = []) {
  const server = createServer({
    memoryService: service,
    source: SOURCE,
    mirror: {
      write: async (opts) => {
        mirrorWrites.push({ ...opts });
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

async function remember(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool({ name: "memory_remember", arguments: { content: "body", ...args } });
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  return { result, text, structured: result.structuredContent as Record<string, unknown> };
}

describe("memory_remember promotion hint and promotion-pending tag (memory-mcp#7)", () => {
  it("hints and tags a new preference with applies_to", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service);

    const { result, text, structured } = await remember(client, {
      key: "preference_x",
      type: "preference",
      applies_to: ["all-repos"],
      tags: ["rules"],
    });

    expect(result.isError).toBeFalsy();
    expect(upserts[0].tags).toEqual(["rules", PROMOTION_PENDING_TAG, SOURCE]);
    expect(structured.tags).toContain(PROMOTION_PENDING_TAG);
    expect(text).toContain("Promote to instructions");
    expect(text).toContain("global agent instructions");
    expect(text).toContain("orchestrator charter");
    expect(text).toContain("this repository's tracker");
    expect(text).toContain(PROMOTION_PENDING_TAG);
    expect(structured.promotion_hint).toEqual(expect.stringContaining("global agent instructions"));
  });

  it("does not duplicate the tag when the caller already passes it", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service);

    await remember(client, {
      key: "preference_x",
      type: "preference",
      applies_to: ["argus"],
      tags: [PROMOTION_PENDING_TAG],
    });

    expect(upserts[0].tags.filter((tag) => tag === PROMOTION_PENDING_TAG)).toHaveLength(1);
  });

  it("adds nothing for a preference without applies_to", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service);

    const { text, structured } = await remember(client, { key: "preference_x", type: "preference" });

    expect(upserts[0].tags).toEqual([SOURCE]);
    expect(text).not.toContain("Promote to instructions");
    expect(structured.promotion_hint).toBeUndefined();
  });

  it.each(["fact", "pattern", "decision", "reference"] as const)("adds nothing for a %s with applies_to", async (type) => {
    const { service, upserts } = fakeService();
    const client = await connect(service);

    const { text, structured } = await remember(client, { key: `${type}_x`, type, applies_to: ["all-repos"] });

    expect(upserts[0].tags).toEqual([SOURCE]);
    expect(text).not.toContain("Promote to instructions");
    expect(structured.promotion_hint).toBeUndefined();
  });

  it("adds nothing without a type", async () => {
    const { service, upserts } = fakeService();
    const client = await connect(service);

    const { text } = await remember(client, { key: "untyped_x", applies_to: ["all-repos"] });

    expect(upserts[0].tags).toEqual([SOURCE]);
    expect(text).not.toContain("Promote to instructions");
  });

  it("keeps the tag, once, and hints again when an update re-sends it", async () => {
    const { service, upserts } = fakeService([row("preference_x", "preference", [PROMOTION_PENDING_TAG, SOURCE], ["all-repos"])]);
    const client = await connect(service);

    const { text } = await remember(client, {
      key: "preference_x",
      type: "preference",
      tags: [PROMOTION_PENDING_TAG],
      reason: "tightened the wording",
    });

    expect(upserts[0].tags.filter((tag) => tag === PROMOTION_PENDING_TAG)).toHaveLength(1);
    expect(text).toContain("Promote to instructions");
  });

  it("clears the tag when an update re-sends tags without it, and stays cleared", async () => {
    const { service, upserts } = fakeService([row("preference_x", "preference", [PROMOTION_PENDING_TAG, SOURCE], ["all-repos"])]);
    const client = await connect(service);

    const cleared = await remember(client, {
      key: "preference_x",
      type: "preference",
      tags: [],
      reason: "promoted to CLAUDE.md in argus-config",
    });
    expect(upserts[0].tags).toEqual([SOURCE]);
    expect(cleared.text).not.toContain("Promote to instructions");
    expect(cleared.structured.promotion_hint).toBeUndefined();

    // A later edit of the cleared row, tags re-sent as recalled, does not re-tag it.
    await remember(client, { key: "preference_x", content: "reworded", tags: [], reason: "reworded" });
    expect(upserts[1].tags).toEqual([SOURCE]);
  });

  it("tags an existing preference the first time an update gives it applies_to", async () => {
    const { service, upserts } = fakeService([row("preference_x", "preference", [SOURCE], null)]);
    const client = await connect(service);

    const { text } = await remember(client, {
      key: "preference_x",
      type: "preference",
      applies_to: ["all-repos"],
      reason: "now a standing rule",
    });

    expect(upserts[0].tags).toEqual([PROMOTION_PENDING_TAG, SOURCE]);
    expect(text).toContain("Promote to instructions");
  });

  it("tags a pattern that is re-typed to preference with applies_to already stored", async () => {
    const { service, upserts } = fakeService([row("pattern_x", "pattern", [SOURCE], ["argus"])]);
    const client = await connect(service);

    await remember(client, { key: "pattern_x", type: "preference", reason: "this is a rule, not a pattern" });

    expect(upserts[0].tags).toEqual([PROMOTION_PENDING_TAG, SOURCE]);
  });

  it("leaves the mirror call as it was: the tag is store-side only", async () => {
    const { service } = fakeService();
    const writes: Array<Record<string, unknown>> = [];
    const client = await connect(service, writes);

    await remember(client, { key: "preference_x", type: "preference", applies_to: ["all-repos"], description: "d" });

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ type: "preference", key: "preference_x", appliesTo: ["all-repos"], description: "d" });
    expect(Object.keys(writes[0])).not.toContain("tags");
  });

  it("describes the hint and the clearing step in the tool description", async () => {
    const client = await connect(fakeService().service);
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "memory_remember")?.description ?? "";
    expect(description).toContain(PROMOTION_PENDING_TAG);
  });
});
