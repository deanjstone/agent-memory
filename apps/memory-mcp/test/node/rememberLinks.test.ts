// memory-mcp#119: memory_remember links every new or updated memory to related
// memories (explicit + search index, resolved only), its source session
// (SESSIONS/), and its source issue/PR (ISSUES/ or GitHub URL until mirrored),
// recording unknown sources as unknown and respecting the 5 KB page cap.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import type { Memory, MemoryService, MemoryType, SearchResult } from "../../src/types.js";
import { splitLinksSection, type SourcePageResolver } from "../../src/utils/memoryLinks.js";
import type { VaultLinkTargets } from "../../src/services/vaultLinkTargets.js";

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

function fakeService(existing: Memory[], searchHits: SearchResult[] = []) {
  const rows = new Map(existing.map((m) => [m.key, m]));
  const service: MemoryService = {
    async stampSourceIfUnchanged() {
      return null;
    },
    async repointMemoryContentIfUnchanged() {
      return null;
    },
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[], topics?: string[]) {
      const stored: Memory = { ...row(key.toLowerCase(), type ?? null, content), tags, applies_to: appliesTo ?? null, topics: topics ?? null };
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
      return searchHits;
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

async function connect(opts: {
  service: MemoryService;
  sessionId?: () => string | undefined;
  resolveSourcePages?: () => SourcePageResolver;
  mirrorWrites?: Array<{ key: string; content: string }>;
  mirrorError?: string;
  /** File names the vault holds; omit for a transport with no vault. */
  vaultFiles?: string[];
  /** Relative paths resolvable from MEMORY/; when set, provides resolvesHref. */
  vaultHrefs?: string[];
}): Promise<Client> {
  const files = opts.vaultFiles;
  const hrefs = opts.vaultHrefs;
  const server = createServer({
    memoryService: opts.service,
    source: "source:test",
    sessionId: opts.sessionId,
    resolveSourcePages: opts.resolveSourcePages,
    resolveLinkTargets:
      files || hrefs
        ? async (): Promise<VaultLinkTargets> => {
            const targets: VaultLinkTargets = {
              fileNamed: (target) => (files ?? []).includes(target),
              frontmatterNamed: async () => false,
            };
            if (hrefs) targets.resolvesHref = (href) => hrefs.includes(href);
            return targets;
          }
        : undefined,
    mirror: {
      write: async (w) => {
        opts.mirrorWrites?.push({ key: w.key, content: w.content });
        return opts.mirrorError ? { ok: false, error: opts.mirrorError } : { ok: true };
      },
      delete: async () => (opts.mirrorError ? { ok: false, error: opts.mirrorError } : { ok: true }),
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

describe("memory_remember links (memory-mcp#119)", () => {
  it("links related memories (explicit + search suggestions, resolved only), mirrored session, and mirrored issue", async () => {
    const knownA = row("conventions/git", "pattern", "Git branching rule");
    const knownB = row("fact/ci-runner", "fact", "CI runner setup");
    const { service, rows } = fakeService([knownA, knownB], [{ ...knownB, similarity: 0.88 }]);
    const client = await connect({
      service,
      sessionId: () => "sess-123",
      resolveSourcePages: () => ({
        resolveSessionPage: async (id) => (id === "sess-123" ? "../SESSIONS/2026-12-08-sess-123.md" : null),
        resolveIssuePage: async (ref) => (ref.number === 119 ? "../ISSUES/agent-memory-119.md" : null),
      }),
    });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "pattern/linking",
        type: "pattern",
        content: "Always link memories to their sources.",
        related: ["conventions/git", "missing/does-not-exist"],
        source_issue: "https://github.com/deanjstone/agent-memory/issues/119",
      },
    });

    expect(result.isError).toBeFalsy();
    const stored = rows.get("pattern/linking")!.content;
    expect(stored).toContain("- Related: [Git branching rule](pattern_git.md), [CI runner setup](fact_ci_runner.md)");
    expect(stored).toContain("- Session: [2026-12-08-sess-123](../SESSIONS/2026-12-08-sess-123.md)");
    expect(stored).toContain("- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)");
    expect(stored).not.toContain("missing/does-not-exist");

    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("missing/does-not-exist");
  });

  it("keeps GitHub URL until mirrored, records unmirrored session id, and records unknown when absent", async () => {
    const { service, rows } = fakeService([]);
    const client = await connect({
      service,
      resolveSourcePages: () => ({
        resolveSessionPage: async () => null,
        resolveIssuePage: async () => null,
      }),
    });

    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/open-issue",
        type: "fact",
        content: "Captured during an open issue.",
        source_issue: "deanjstone/agent-memory#119",
      },
    });

    const openStored = rows.get("fact/open-issue")!.content;
    expect(openStored).toContain("- Related: none");
    expect(openStored).toContain("- Session: unknown");
    expect(openStored).toContain("- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)");

    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/no-sources",
        type: "fact",
        content: "Captured with no sources.",
      },
    });

    const unknownStored = rows.get("fact/no-sources")!.content;
    expect(unknownStored).toContain("- Session: unknown");
    expect(unknownStored).toContain("- Issue/PR: unknown");
  });

  it("is idempotent on update, preserves prior sources when omitted, and swaps URL for ISSUES/ once mirrored", async () => {
    const { service, rows } = fakeService([]);
    let issueMirrored = false;
    const client = await connect({
      service,
      sessionId: () => "sess-live",
      resolveSourcePages: () => ({
        resolveSessionPage: async () => null,
        resolveIssuePage: async (ref) => (issueMirrored && ref.number === 119 ? "../ISSUES/agent-memory-119.md" : null),
      }),
    });

    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/update",
        type: "fact",
        content: "Version one.",
        source_issue: "https://github.com/deanjstone/agent-memory/issues/119",
      },
    });
    const v1 = rows.get("fact/update")!.content;
    expect(v1).toContain("- Session: `sess-live` (unmirrored)");
    expect(v1).toContain("- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)");

    // Issue is now closed and mirrored; caller recalls v1 (which includes ## Links) and updates it.
    issueMirrored = true;
    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/update",
        type: "fact",
        content: v1.replace("Version one.", "Version two."),
        reason: "clarified wording",
      },
    });

    const v2 = rows.get("fact/update")!.content;
    expect(v2.match(/## Links/g)).toHaveLength(1);
    expect(v2).toContain("Version two.");
    expect(v2).toContain("- Session: `sess-live` (unmirrored)");
    expect(v2).toContain("- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)");
  });

  it("trims optional related links so links do not push a fitting memory over 5 KB", async () => {
    const relatedRows = Array.from({ length: 6 }, (_, i) =>
      row(`fact/related-${i}`, "fact", `A fairly long related memory title number ${i} for testing`)
    );
    const { service, rows } = fakeService(
      relatedRows,
      relatedRows.map((m) => ({ ...m, similarity: 0.9 }))
    );
    const client = await connect({ service });

    const tightBody = "x".repeat(4600);
    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/tight",
        type: "fact",
        content: tightBody,
      },
    });

    const stored = rows.get("fact/tight")!.content;
    // With frontmatter budget (~250 B), total stays under 5120 B.
    expect(Buffer.byteLength(stored, "utf8")).toBeLessThan(5120);
    expect(stored).toContain("## Links");
    expect(stored).toContain("- Session: unknown");
    expect(stored).toContain("- Issue/PR: unknown");
  });
});

const NO_SOURCE_PAGES = (): SourcePageResolver => ({
  resolveSessionPage: async () => null,
  resolveIssuePage: async () => null,
});

describe("memory_remember provenance and exact links (memory-mcp#154)", () => {
  it("keeps the recorded session on an update made from another session", async () => {
    const { service, rows } = fakeService([]);
    let liveSession = "sess-original";
    const client = await connect({ service, sessionId: () => liveSession, resolveSourcePages: NO_SOURCE_PAGES });

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/provenance", type: "fact", content: "Version one.", source_issue: "deanjstone/agent-memory#119" },
    });
    liveSession = "sess-editor";
    await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/provenance",
        type: "fact",
        content: rows.get("fact/provenance")!.content.replace("Version one.", "Version two."),
        reason: "wording",
      },
    });

    const stored = rows.get("fact/provenance")!.content;
    expect(stored).toContain("Version two.");
    expect(stored).toContain("- Session: `sess-original` (unmirrored)");
    expect(stored).not.toContain("sess-editor");
    expect(stored).toContain("- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)");
  });

  it("takes an explicit session_id over the recorded one on update", async () => {
    const { service, rows } = fakeService([]);
    const client = await connect({ service, sessionId: () => "sess-server", resolveSourcePages: NO_SOURCE_PAGES });

    await client.callTool({ name: "memory_remember", arguments: { key: "fact/explicit", type: "fact", content: "One." } });
    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/explicit", type: "fact", content: "Two.", reason: "moved", session_id: "sess-explicit" },
    });

    expect(rows.get("fact/explicit")!.content).toContain("- Session: `sess-explicit` (unmirrored)");
  });

  it("keeps the recorded issue when the stored ## Links block has no session line", async () => {
    const partial = "Version one.\n\n## Links\n\n- Related: none\n- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)";
    const { service, rows } = fakeService([row("fact/partial", "fact", partial)]);
    const client = await connect({ service, sessionId: () => "sess-now", resolveSourcePages: NO_SOURCE_PAGES });

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/partial", type: "fact", content: "Version two.", reason: "wording" },
    });

    const stored = rows.get("fact/partial")!.content;
    expect(stored.match(/## Links/g)).toHaveLength(1);
    expect(stored).not.toContain("Version one.");
    expect(stored).toContain("- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)");
  });

  it("related_exact writes only the given keys, with no search suggestions", async () => {
    const known = row("conventions/git", "pattern", "Git branching rule");
    const suggested = row("fact/ci-runner", "fact", "CI runner setup");
    const { service, rows } = fakeService([known, suggested], [{ ...suggested, similarity: 0.9 }]);
    const client = await connect({ service, resolveSourcePages: NO_SOURCE_PAGES });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "pattern/exact", type: "pattern", content: "Exact links.", related: ["conventions/git"], related_exact: true },
    });

    expect(result.isError).toBeFalsy();
    const stored = rows.get("pattern/exact")!.content;
    expect(stored).toContain("- Related: [Git branching rule](pattern_git.md)");
    expect(stored).not.toContain("CI runner setup");
  });

  it("links_only rewrites just the managed links: body, type, tags, topics and sources stay", async () => {
    const known = row("conventions/git", "pattern", "Git branching rule");
    const suggested = row("fact/ci-runner", "fact", "CI runner setup");
    const original =
      "Original body line.\n\n## Links\n\n- Related: none\n- Session: `sess-original` (unmirrored)\n- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)";
    const existing: Memory = { ...row("fact/links-only", "fact", original), tags: ["convention", "source:claude-code"], topics: ["memory-and-vault"] };
    const { service, rows } = fakeService([existing, known, suggested], [{ ...suggested, similarity: 0.9 }]);
    const mirrorWrites: Array<{ key: string; content: string }> = [];
    const client = await connect({ service, sessionId: () => "sess-editor", mirrorWrites, resolveSourcePages: NO_SOURCE_PAGES });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/links-only", links_only: true, related: ["conventions/git"], reason: "link backfill" },
    });

    expect(result.isError).toBeFalsy();
    const stored = rows.get("fact/links-only")!;
    expect(splitLinksSection(stored.content).body).toBe("Original body line.");
    expect(stored.content.match(/## Links/g)).toHaveLength(1);
    expect(stored.content).toContain("- Related: [Git branching rule](pattern_git.md)");
    expect(stored.content).not.toContain("CI runner setup");
    expect(stored.content).toContain("- Session: `sess-original` (unmirrored)");
    expect(stored.content).toContain("- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)");
    expect(stored.type).toBe("fact");
    expect(stored.tags).toEqual(["convention", "source:claude-code"]);
    expect(stored.topics).toEqual(["memory-and-vault"]);
    expect(mirrorWrites.at(-1)?.content).toBe(stored.content);
  });

  it("links_only refuses a memory that does not exist and writes nothing", async () => {
    const { service, rows } = fakeService([]);
    const client = await connect({ service, resolveSourcePages: NO_SOURCE_PAGES });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact/missing", links_only: true, reason: "backfill" },
    });

    expect(result.isError).toBe(true);
    expect(rows.has("fact/missing")).toBe(false);
  });

  it("refuses a full write with no content and writes nothing", async () => {
    const { service, rows } = fakeService([]);
    const client = await connect({ service, resolveSourcePages: NO_SOURCE_PAGES });

    const result = await client.callTool({ name: "memory_remember", arguments: { key: "fact/no-body", type: "fact" } });

    expect(result.isError).toBe(true);
    expect(rows.has("fact/no-body")).toBe(false);
  });
});

describe("memory_remember related links follow the vault (memory-mcp#183)", () => {
  it("drops a suggested or explicit link whose page is gone from the vault", async () => {
    const live = row("fact_live", "fact", "Live page");
    const gone = row("fact_gone", "fact", "Deleted page");
    const alsoGone = row("fact_also_gone", "fact", "Also deleted");
    const { service, rows } = fakeService([live, gone, alsoGone], [
      { ...alsoGone, similarity: 0.95 },
      { ...live, similarity: 0.9 },
    ]);
    const client = await connect({ service, vaultFiles: ["fact_live.md"] });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_new", type: "fact", content: "New.", related: ["fact_gone"] },
    });

    expect(rows.get("fact_new")!.content).toContain("- Related: [Live page](fact_live.md)\n");
    expect(result.structuredContent).toMatchObject({ unresolved_related: ["fact_gone"] });
  });

  it("never links a page to itself through a second row with the same file name", async () => {
    const twin = row("reference_x_thing", "reference", "Older body");
    const { service, rows } = fakeService([row("x-thing", "reference"), twin], [{ ...twin, similarity: 0.99 }]);
    const client = await connect({ service, vaultFiles: ["reference_x_thing.md"] });

    await client.callTool({
      name: "memory_remember",
      arguments: { key: "x-thing", type: "reference", content: "New body.", reason: "edit", related: ["reference_x_thing"] },
    });

    expect(rows.get("x-thing")!.content).toContain("- Related: none");
  });

  it("drops a target whose file exists only outside MEMORY/ when resolvesHref is provided (memory-mcp#218)", async () => {
    const live = row("fact_live", "fact", "Live page");
    const archivedOnly = row("fact_archived", "fact", "Archived only");
    const { service, rows } = fakeService([live, archivedOnly], [
      { ...archivedOnly, similarity: 0.95 },
      { ...live, similarity: 0.9 },
    ]);
    // fileNamed would say true (e.g. ARCHIVE/memory/fact_archived.md), but resolvesHref checks MEMORY/.
    const client = await connect({
      service,
      vaultFiles: ["fact_live.md", "fact_archived.md"],
      vaultHrefs: ["fact_live.md"],
    });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_new", type: "fact", content: "New.", related: ["fact_archived"] },
    });

    expect(rows.get("fact_new")!.content).toContain("- Related: [Live page](fact_live.md)\n");
    expect(rows.get("fact_new")!.content).not.toContain("fact_archived.md");
    expect(result.structuredContent).toMatchObject({ unresolved_related: ["fact_archived"] });
  });
});

describe("a failed mirror returns its reason (memory-mcp#183)", () => {
  it("puts the reason in structuredContent on remember", async () => {
    const { service } = fakeService([]);
    const client = await connect({ service, mirrorError: "check: FAIL at reachability lint" });

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "fact_new", type: "fact", content: "New." },
    });

    expect(result.structuredContent).toMatchObject({
      mirror_status: "failed",
      mirror_error: "check: FAIL at reachability lint",
    });
  });

  it("puts the reason in structuredContent on forget", async () => {
    const { service } = fakeService([row("fact_old", "fact")]);
    const client = await connect({ service, mirrorError: "vault is mid-rebase" });

    const result = await client.callTool({ name: "memory_forget", arguments: { key: "fact_old" } });

    expect(result.structuredContent).toMatchObject({ mirror_status: "failed", mirror_error: "vault is mid-rebase" });
  });
});
