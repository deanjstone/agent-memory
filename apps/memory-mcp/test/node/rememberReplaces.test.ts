// memory-mcp#8 (decision in memory-mcp#1): a NEW preference is refused when
// same-topic preferences already exist, until the writer passes
// `replaces: [names]` or `replaces: "none"`. Nothing else changes: updates to an
// existing preference, other types, and a preference with no candidates all
// write as before.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { CAIRN_FALLBACK_TOPIC } from "../../src/constants.js";
import {
  PREFERENCE_SEMANTIC_MATCH,
  PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE,
} from "../../src/constants.js";
import type { Memory, MemoryService, MemoryType, SearchResult } from "../../src/types.js";

const SOURCE = "source:test";

function row(
  key: string,
  type: MemoryType | null,
  extra: { content?: string; topics?: string[] | null; appliesTo?: string[] | null } = {}
): Memory {
  return {
    id: `id-${key}`,
    key,
    content: extra.content ?? `Rule for ${key}.\n\n**Why:** because.`,
    tags: [],
    type,
    created_at: "2026-11-15T00:00:00.000Z",
    updated_at: "2026-11-15T00:00:00.000Z",
    content_hash: null,
    applies_to: extra.appliesTo ?? null,
    topics: extra.topics ?? null,
  };
}

// `similar` stands in for the data layer's semantic search: key -> similarity.
function fakeService(existing: Memory[], similar: Record<string, number> = {}, searchThrows = false) {
  const rows = new Map(existing.map((m) => [m.key, m]));
  const upserts: string[] = [];
  const searches: string[] = [];
  const service = {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[], topics?: string[], lifecycle?: Partial<Memory>) {
      upserts.push(key);
      const before = rows.get(key);
      const stored: Memory = {
        ...row(key, type ?? before?.type ?? null, {
          content,
          appliesTo: appliesTo ?? before?.applies_to ?? null,
          topics: topics ?? before?.topics ?? null,
        }),
        tags,
        status: lifecycle?.status ?? before?.status,
        stale_after: lifecycle?.stale_after ?? before?.stale_after,
        superseded_by: lifecycle?.superseded_by ?? before?.superseded_by,
        superseded_at: lifecycle?.superseded_at ?? before?.superseded_at,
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
    async searchMemories(query: string): Promise<SearchResult[]> {
      searches.push(query);
      if (searchThrows) throw new Error("embedding service down");
      return Object.entries(similar)
        .filter(([key]) => rows.has(key))
        .map(([key, similarity]) => ({ ...rows.get(key)!, similarity }));
    },
  } as MemoryService;
  return { service, upserts, searches };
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
  const result = await client.callTool({ name: "memory_remember", arguments: { content: "body", tags: [], ...args } });
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  return { result, text, structured: result.structuredContent as Record<string, unknown> | undefined };
}

describe("memory_remember replaces on a new preference (memory-mcp#8)", () => {
  const homelabPref = row("preference_sample_ssh", "preference", {
    content: "Always reach the homelab over Tailscale SSH.\n\n**Why:** no public ports.",
    topics: ["homelab"],
  });

  describe("refuse: candidates exist and no `replaces`", () => {
    it("refuses a new preference that shares a topic, listing each candidate's name and description", async () => {
      const { service, upserts } = fakeService([
        homelabPref,
        row("preference_homelab_backups", "preference", { content: "Back up nightly.\n\nmore", topics: ["homelab", "backups"] }),
      ]);
      const client = await connect(service);

      const { result, text } = await remember(client, { key: "preference_new", type: "preference", topic: ["homelab"] });

      expect(result.isError).toBe(true);
      expect(text).toContain("preference_sample_ssh");
      expect(text).toContain("Always reach the homelab over Tailscale SSH.");
      expect(text).toContain("preference_homelab_backups");
      expect(text).toContain("Back up nightly.");
      expect(text).toContain("replaces");
      expect(text).toContain("Nothing was written");
      expect(upserts).toEqual([]);
    });

    it("writes nothing to the mirror when it refuses", async () => {
      const { service } = fakeService([homelabPref]);
      const mirrorWrites: Array<Record<string, unknown>> = [];
      const client = await connect(service, mirrorWrites);

      await remember(client, { key: "preference_new", type: "preference", topic: "homelab" });

      expect(mirrorWrites).toEqual([]);
    });

    it("does not count the fallback topic as an overlap", async () => {
      const { service, upserts } = fakeService([row("preference_a", "preference", { topics: [CAIRN_FALLBACK_TOPIC] })]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_b", type: "preference", topic: CAIRN_FALLBACK_TOPIC });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_b"]);
    });

    it("refuses on a semantic match at or above the threshold", async () => {
      const { service, upserts } = fakeService([homelabPref], { preference_sample_ssh: PREFERENCE_SEMANTIC_MATCH });
      const client = await connect(service);

      const { result, text } = await remember(client, { key: "preference_new", type: "preference", topic: "other" });

      expect(result.isError).toBe(true);
      expect(text).toContain("preference_sample_ssh");
      expect(upserts).toEqual([]);
    });

    it("lets a semantic match just below the threshold through", async () => {
      const { service, upserts } = fakeService([homelabPref], { preference_sample_ssh: PREFERENCE_SEMANTIC_MATCH - 0.01 });
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", topic: "other" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new"]);
    });

    it("lowers the semantic bar when the scopes overlap", async () => {
      const scoped = row("preference_scoped", "preference", { appliesTo: ["homelab"] });
      const { service } = fakeService([scoped], { preference_scoped: PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE });
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", applies_to: ["homelab"] });
      expect(result.isError).toBe(true);

      const apart = await remember(client, { key: "preference_other", type: "preference", applies_to: ["wsl2"] });
      expect(apart.result.isError).toBeFalsy();
    });

    it("treats a shared scope alone as no candidate", async () => {
      const { service, upserts } = fakeService([row("preference_scoped", "preference", { appliesTo: ["all-repos"] })]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", applies_to: ["all-repos"] });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new"]);
    });

    it("ignores candidates that are not preferences", async () => {
      const { service, upserts } = fakeService(
        [row("pattern_homelab", "pattern", { topics: ["homelab"] })],
        { pattern_homelab: 0.99 }
      );
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", topic: "homelab" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new"]);
    });

    it("falls back to topic overlap when semantic search fails", async () => {
      const { service, upserts } = fakeService([homelabPref], {}, true);
      const client = await connect(service);

      const refused = await remember(client, { key: "preference_new", type: "preference", topic: "homelab" });
      expect(refused.result.isError).toBe(true);

      const open = await remember(client, { key: "preference_far", type: "preference", topic: "elsewhere" });
      expect(open.result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_far"]);
    });
  });

  describe("proceed: `replaces: none`", () => {
    it("writes the preference despite candidates", async () => {
      const { service, upserts } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result, structured } = await remember(client, {
        key: "preference_new",
        type: "preference",
        topic: "homelab",
        replaces: "none",
      });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new"]);
      expect(structured?.replaces).toBeUndefined();
    });
  });

  describe("proceed: `replaces: [names]`", () => {
    it("marks each named preference predecessor superseded", async () => {
      const { service, upserts } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result, text, structured } = await remember(client, {
        key: "preference_new",
        type: "preference",
        topic: "homelab",
        replaces: ["preference_sample_ssh"],
      });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new", "preference_sample_ssh"]);
      expect(text).toContain("preference_sample_ssh");
      expect(text).toContain("marks it superseded");
      expect((await service.getMemoryByKey("preference_sample_ssh"))?.status).toBe("superseded");
      expect((await service.getMemoryByKey("preference_sample_ssh"))?.superseded_by).toBe("preference_new");
      expect(structured?.replaces).toEqual(["preference_sample_ssh"]);
      expect(structured?.replaces_hint).toEqual(expect.stringContaining("preference_sample_ssh"));
    });

    it("allows a new memory of any type to supersede another type", async () => {
      const old = row("fact_old", "fact");
      const { service } = fakeService([old]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "decision_new", type: "decision", replaces: ["fact_old"] });

      expect(result.isError).toBeFalsy();
      await expect(service.getMemoryByKey("fact_old")).resolves.toMatchObject({
        status: "superseded",
        superseded_by: "decision_new",
      });
    });

    it("matches names case-insensitively", async () => {
      const { service } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result, structured } = await remember(client, {
        key: "preference_new",
        type: "preference",
        topic: "homelab",
        replaces: ["Preference_Sample_SSH"],
      });

      expect(result.isError).toBeFalsy();
      expect(structured?.replaces).toEqual(["preference_sample_ssh"]);
    });

    it("refuses a name that does not exist, writing nothing", async () => {
      const { service, upserts } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result, text } = await remember(client, {
        key: "preference_new",
        type: "preference",
        topic: "homelab",
        replaces: ["preference_nope"],
      });

      expect(result.isError).toBe(true);
      expect(text).toContain("preference_nope");
      expect(text).toContain("does not exist");
      expect(upserts).toEqual([]);
    });

    it("refuses a name that is not a preference", async () => {
      const { service, upserts } = fakeService([homelabPref, row("pattern_x", "pattern")]);
      const client = await connect(service);

      const { result, text } = await remember(client, {
        key: "preference_new",
        type: "preference",
        topic: "homelab",
        replaces: ["pattern_x"],
      });

      expect(result.isError).toBe(true);
      expect(text).toContain("pattern_x");
      expect(text).toContain("not a preference");
      expect(upserts).toEqual([]);
    });

    it("refuses a preference that names itself", async () => {
      const { service, upserts } = fakeService([]);
      const client = await connect(service);

      const { result, text } = await remember(client, {
        key: "preference_new",
        type: "preference",
        replaces: ["preference_new"],
      });

      expect(result.isError).toBe(true);
      expect(text).toContain("itself");
      expect(upserts).toEqual([]);
    });

    it("validates names even when there are no candidates", async () => {
      const { service, upserts } = fakeService([]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", replaces: ["preference_nope"] });

      expect(result.isError).toBe(true);
      expect(upserts).toEqual([]);
    });

    it("rejects an empty list", async () => {
      const { service } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_new", type: "preference", topic: "homelab", replaces: [] });

      expect(result.isError).toBe(true);
    });
  });

  describe("no friction", () => {
    it("writes a new preference with no candidates, `replaces` optional", async () => {
      const { service, upserts, searches } = fakeService([row("preference_far", "preference", { topics: ["wsl2"] })]);
      const client = await connect(service);

      const { result, structured } = await remember(client, { key: "preference_new", type: "preference", topic: "homelab" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_new"]);
      expect(structured?.replaces).toBeUndefined();
      expect(searches.length).toBe(1);
    });

    it("does not touch an update to an existing preference", async () => {
      const { service, upserts } = fakeService([
        homelabPref,
        row("preference_homelab_backups", "preference", { topics: ["homelab"] }),
      ]);
      const client = await connect(service);

      const { result } = await remember(client, {
        key: "preference_sample_ssh",
        type: "preference",
        topic: "homelab",
        reason: "tightened",
      });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_sample_ssh"]);
    });

    it("does not touch an update that omits the type", async () => {
      const { service, upserts } = fakeService([homelabPref, row("preference_b", "preference", { topics: ["homelab"] })]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "preference_sample_ssh", reason: "tightened" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["preference_sample_ssh"]);
    });

    it("does not touch any other type", async () => {
      const { service, upserts } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "pattern_new", type: "pattern", topic: "homelab" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["pattern_new"]);
    });

    it("does not touch an untyped write", async () => {
      const { service, upserts } = fakeService([homelabPref]);
      const client = await connect(service);

      const { result } = await remember(client, { key: "note_new" });

      expect(result.isError).toBeFalsy();
      expect(upserts).toEqual(["note_new"]);
    });
  });

  describe("re-typing an existing row to preference", () => {
    it("counts as a new preference", async () => {
      const { service, upserts } = fakeService([homelabPref, row("fact_x", "fact")]);
      const client = await connect(service);

      const { result } = await remember(client, {
        key: "fact_x",
        type: "preference",
        topic: "homelab",
        reason: "it is a rule",
      });

      expect(result.isError).toBe(true);
      expect(upserts).toEqual([]);
    });
  });
});

describe("memory_remember lifecycle metadata", () => {
  it("stores and mirrors status and stale_after", async () => {
    const { service } = fakeService([]);
    const writes: Array<Record<string, unknown>> = [];
    const client = await connect(service, writes);

    const { result } = await remember(client, {
      key: "fact/review-date",
      type: "fact",
      status: "stable",
      stale_after: "2026-12-31",
    });

    expect(result.isError).toBeFalsy();
    await expect(service.getMemoryByKey("fact/review-date")).resolves.toMatchObject({
      status: "stable",
      stale_after: "2026-12-31",
    });
    expect(writes[0]).toMatchObject({ status: "stable", staleAfter: "2026-12-31" });
  });
});
