// agent-memory#31: a caller that writes many memories in one run (vault-maintain's
// extraction step) can defer each call's own vault mirror commit and let the
// store→files reconciler mirror the whole batch in one commit. The store row is
// still written on the call, so nothing is lost if the reconciler run never comes.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryLifecycle, MemoryService, MemoryType, SearchResult } from "../../src/types.js";

function row(key: string, type: MemoryType | null, content = `Title for ${key}\n\nBody.`): Memory {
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

function fakeService(existing: Memory[] = []) {
  const rows = new Map(existing.map((m) => [m.key, m]));
  const service: MemoryService = {
    async stampSourceIfUnchanged() {
      return null;
    },
    async repointMemoryContentIfUnchanged() {
      return null;
    },
    async upsertMemory(
      key: string,
      content: string,
      tags: string[],
      type?: MemoryType,
      appliesTo?: string[],
      topics?: string[],
      lifecycle?: MemoryLifecycle
    ) {
      const stored: Memory = {
        ...row(key.toLowerCase(), type ?? null, content),
        tags,
        applies_to: appliesTo ?? null,
        topics: topics ?? null,
      };
      if (lifecycle?.status !== undefined) stored.status = lifecycle.status;
      if (lifecycle?.stale_after !== undefined) stored.stale_after = lifecycle.stale_after;
      if (lifecycle?.superseded_by !== undefined) stored.superseded_by = lifecycle.superseded_by;
      if (lifecycle?.superseded_at !== undefined) stored.superseded_at = lifecycle.superseded_at;
      rows.set(stored.key, stored);
      return stored;
    },
    async getMemoryByKey(key: string) {
      return rows.get(key.toLowerCase()) ?? null;
    },
    async getAllMemories(): Promise<Memory[]> {
      return [...rows.values()];
    },
    async searchMemories(): Promise<SearchResult[]> {
      return [];
    },
    async listMemories(): Promise<Memory[]> {
      return [...rows.values()];
    },
    async deleteMemory() {
      return null;
    },
    async logRecallEvents() {},
    async queryRecallEvents() {
      return [];
    },
    async getTombstonedMemories() {
      return [];
    },
  };
  return { service, rows };
}

async function connect(
  service: MemoryService,
  mirrorWrites: Array<{ key: string; type: MemoryType }>,
  extra: {
    resolveLinkTargets?: () => Promise<{
      fileNamed: (target: string) => boolean;
      frontmatterNamed: (target: string) => Promise<boolean>;
    }>;
  } = {}
): Promise<Client> {
  const server = createServer({
    memoryService: service,
    source: "source:test",
    ...extra,
    mirror: {
      write: async (opts) => {
        mirrorWrites.push({ key: opts.key, type: opts.type });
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

const statusOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.structuredContent as { mirror_status?: string } | undefined)?.mirror_status;
const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0].text;

describe("memory_remember defer_mirror", () => {
  it("stores the typed row, skips the per-call mirror write, and reports mirror_status deferred", async () => {
    const { service, rows } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/batched", type: "fact", content: "Batched mirror write.", defer_mirror: true },
    });

    expect(result.isError).toBeFalsy();
    expect(mirrorWrites).toEqual([]);
    expect(statusOf(result)).toBe("deferred");
    expect(textOf(result)).toContain("deferred to the reconciler");
    expect(rows.get("fact/batched")?.type).toBe("fact");
  });

  it("still mirrors synchronously by default", async () => {
    const { service } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/immediate", type: "fact", content: "Immediate mirror write." },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites).toEqual([{ key: "fact/immediate", type: "fact" }]);
  });

  it("mirrors an update synchronously even when defer_mirror is passed", async () => {
    // The store keeps no previous body hash, so the reconciler would see the
    // vault's old page as a hand edit and refuse the write as diverged.
    const { service, rows } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/updated", type: "fact", content: "Version one." },
    });
    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/updated",
        type: "fact",
        content: "Version two.",
        reason: "wording",
        defer_mirror: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites).toEqual([
      { key: "fact/updated", type: "fact" },
      { key: "fact/updated", type: "fact" },
    ]);
    expect(rows.get("fact/updated")?.content).toContain("Version two.");
  });

  it("mirrors synchronously when a description is supplied, because the store has no description column", async () => {
    const { service } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/described",
        type: "fact",
        content: "Body.",
        description: "Described fact",
        defer_mirror: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites).toEqual([{ key: "fact/described", type: "fact" }]);
  });

  it("keeps a link to a row deferred in this session, and drops a link to an old page-less row", async () => {
    const old = row("fact/old-page-less", "fact", "Old unreferenced body.");
    const { service, rows } = fakeService([old]);
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites, {
      resolveLinkTargets: async () => ({
        fileNamed: () => false,
        frontmatterNamed: async () => false,
      }),
    });

    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/earlier",
        type: "fact",
        content: "Earlier deferred body.",
        defer_mirror: true,
      },
    });
    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/later",
        type: "fact",
        content: "Later deferred body.",
        related: ["fact/earlier", "fact/old-page-less"],
        defer_mirror: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("deferred");
    expect(rows.get("fact/later")?.content).toContain("[Earlier deferred body.](fact_earlier.md)");
    expect(rows.get("fact/later")?.content).not.toContain("fact_old_page_less");
  });

  it("mirrors synchronously when the write supersedes a predecessor", async () => {
    // The predecessor is an existing page; deferring its status update would
    // risk the reconciler refusing it as diverged, and its page would point at
    // a replacement whose page does not exist yet.
    const old = row("fact/old", "fact", "Old body.");
    const { service, rows } = fakeService([old]);
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/new",
        type: "fact",
        content: "New body.",
        replaces: ["fact/old"],
        defer_mirror: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites.map((w) => w.key)).toEqual(["fact/new", "fact/old"]);
    expect(rows.get("fact/new")?.type).toBe("fact");
    expect(rows.get("fact/old")?.status).toBe("superseded");
  });

  it("mirrors synchronously when the vault already holds a page for the key", async () => {
    const { service } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites, {
      resolveLinkTargets: async () => ({
        fileNamed: () => true,
        frontmatterNamed: async () => false,
      }),
    });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/orphan", type: "fact", content: "Store lost the row.", defer_mirror: true },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites).toEqual([{ key: "fact/orphan", type: "fact" }]);
  });

  it("mirrors synchronously when reason is supplied", async () => {
    const { service } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/with-reason",
        type: "fact",
        content: "Body.",
        reason: "had to record why",
        defer_mirror: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBe("written");
    expect(mirrorWrites).toEqual([{ key: "fact/with-reason", type: "fact" }]);
  });

  it("does not report deferred when no type was given (nothing to mirror)", async () => {
    const { service } = fakeService();
    const mirrorWrites: Array<{ key: string; type: MemoryType }> = [];
    const client = await connect(service, mirrorWrites);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "untyped/note", content: "Untyped.", defer_mirror: true },
    });

    expect(result.isError).toBeFalsy();
    expect(statusOf(result)).toBeUndefined();
    expect(mirrorWrites).toEqual([]);
  });
});
