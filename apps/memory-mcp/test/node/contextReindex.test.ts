// Real-filesystem tests for the files→store reindex (context#174 section D).
// A throwaway git vault per test — never ~/cairn — and an in-memory store, so
// nothing here touches Supabase, D1 or the Worker.
//
// Everything asserts on external behaviour: which rows exist afterwards, and
// what the result reported. Nothing names a private function.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { reindexFromDisk } from "../../src/services/contextReindex.js";
import type { Memory, MemoryType } from "../../src/types.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let prevVaultPath: string | undefined;
let prevStateFile: string | undefined;

class FakeStore {
  rows: Memory[] = [];
  upsertedTopics: (string[] | undefined)[] = [];
  deletes: string[] = [];

  constructor(rows: Partial<Memory>[] = []) {
    for (const r of rows) this.add(r);
  }

  add(r: Partial<Memory>): Memory {
    const row: Memory = {
      id: r.id ?? `id-${this.rows.length + 1}`,
      key: r.key ?? `key-${this.rows.length + 1}`,
      content: r.content ?? "content",
      tags: r.tags ?? [],
      type: (r.type === undefined ? "pattern" : r.type) as MemoryType | null,
      created_at: "2026-09-01T00:00:00.000Z",
      updated_at: "2026-09-01T00:00:00.000Z",
    };
    this.rows.push(row);
    return row;
  }

  async getAllMemories(limit = 1000): Promise<Memory[]> {
    return this.rows.slice(0, limit).map((r) => ({ ...r, tags: [...r.tags] }));
  }

  async upsertMemory(
    key: string,
    content: string,
    tags: string[],
    type?: MemoryType,
    _appliesTo?: string[],
    topics?: string[]
  ): Promise<Memory> {
    this.upsertedTopics.push(topics);
    const existing = this.rows.find((r) => r.key === key);
    if (!existing) return this.add({ key, content, tags, type });
    existing.content = content;
    existing.tags = [...tags];
    if (type) existing.type = type;
    return existing;
  }

  async deleteMemory(key: string) {
    const hit = this.rows.find((r) => r.key === key);
    if (!hit) return null;
    this.deletes.push(key);
    this.rows = this.rows.filter((r) => r.key !== key);
    return { key: hit.key, type: hit.type };
  }

  keys(): string[] {
    return this.rows.map((r) => r.key).sort();
  }
}

function page(name: string, type = "pattern", body = "Body text."): string {
  return `---\nname: ${name}\ndescription: fixture\ntype: ${type}\n---\n\n${body}\n`;
}

async function writePage(rel: string, contents: string): Promise<void> {
  const full = path.join(vaultDir, rel);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, contents, "utf8");
}

async function writeMarker(keys: string[] | "corrupt" | null): Promise<void> {
  const full = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
  if (keys === null) return;
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, keys === "corrupt" ? "{ not json" : JSON.stringify({ reconciledKeys: keys }), "utf8");
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "reindex-vault-"));
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: vaultDir });
  await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: vaultDir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: vaultDir });
  prevVaultPath = process.env.CAIRN_VAULT_PATH;
  prevStateFile = process.env.CAIRN_RECONCILE_STATE_FILE;
  process.env.CAIRN_VAULT_PATH = vaultDir;
  delete process.env.CAIRN_RECONCILE_STATE_FILE;
});

afterEach(async () => {
  if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
  else process.env.CAIRN_VAULT_PATH = prevVaultPath;
  if (prevStateFile === undefined) delete process.env.CAIRN_RECONCILE_STATE_FILE;
  else process.env.CAIRN_RECONCILE_STATE_FILE = prevStateFile;
  await rm(vaultDir, { recursive: true, force: true });
});

function pageWithTopics(name: string, topics: string[], body = "Body text."): string {
  const list = topics.map((t) => `  - ${t}`).join("\n");
  return `---\nname: ${name}\ndescription: fixture\ntype: pattern\ntopics:\n${list}\n---\n\n${body}\n`;
}

describe("reindexFromDisk topics (argus#1048)", () => {
  it("carries a page's topics onto a row it creates", async () => {
    await writePage("MEMORY/pattern_one.md", pageWithTopics("pattern_one", ["homelab", "ci"]));
    const store = new FakeStore();
    await reindexFromDisk({ store });
    expect(store.upsertedTopics).toEqual([["homelab", "ci"]]);
  });

  it("carries a page's topics onto a row it refreshes", async () => {
    await writePage("MEMORY/pattern_one.md", pageWithTopics("pattern_one", ["wsl2"], "Edited."));
    const store = new FakeStore([{ key: "pattern_one", type: "pattern", content: "Stale." }]);
    await reindexFromDisk({ store });
    expect(store.upsertedTopics).toEqual([["wsl2"]]);
  });

  it("states no topics for a page that has none, so the stored ones are kept", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one"));
    const store = new FakeStore();
    await reindexFromDisk({ store });
    expect(store.upsertedTopics).toEqual([undefined]);
  });
});

describe("reindexFromDisk", () => {
  it("rebuilds every classified page into an empty store", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one"));
    await writePage("MEMORY/decision_two.md", page("decision_two", "decision"));
    const store = new FakeStore();

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.classified).toBe(2);
    expect(result.upserted).toBe(2);
    expect(store.keys()).toEqual(["decision_two", "pattern_one"]);
  });

  it("survives dropping the store entirely — rebuild restores every row", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one", "pattern", "First."));
    await writePage("MEMORY/decision_two.md", page("decision_two", "decision", "Second."));
    await writePage("MEMORY/reference_three.md", page("reference_three", "reference", "Third."));

    const populated = new FakeStore();
    await reindexFromDisk({ store: populated });
    const before = populated.keys();
    const beforeContent = populated.rows.map((r) => r.content.trim()).sort();

    // Drop it.
    const dropped = new FakeStore();
    expect(dropped.keys()).toEqual([]);

    await reindexFromDisk({ store: dropped });

    expect(dropped.keys()).toEqual(before);
    expect(dropped.rows.map((r) => r.content.trim()).sort()).toEqual(beforeContent);
  });

  it("sees nested pages and excludes them by type, not by scan depth", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one"));
    // The 366 sessions/ and 4 staged/ files context#174 measured: nested, and
    // carrying a non-memory type. A one-level readdir would miss them entirely;
    // this must see them and then decline them.
    await writePage("MEMORY/sessions/2026-09-01-session.md", page("session_log", "Session"));
    await writePage("MEMORY/staged/draft.md", page("draft", "Draft"));
    const store = new FakeStore();

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scanned).toBe(3); // all three were seen
    expect(result.classified).toBe(1); // only one classified
    expect(store.keys()).toEqual(["pattern_one"]);
  });

  it("classifies a nested page that IS memory, wherever it sits", async () => {
    // Location carries no meaning (context#154). A memory outside MEMORY/ must
    // still rebuild.
    await writePage("06.REFERENCE/pattern_moved.md", page("pattern_moved"));
    const store = new FakeStore();

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(store.keys()).toEqual(["pattern_moved"]);
  });

  it("ignores gitignored backups carrying real memory types", async () => {
    await writeFile(path.join(vaultDir, ".gitignore"), ".stversions/\n", "utf8");
    await writePage("MEMORY/pattern_one.md", page("pattern_one"));
    await writePage(".stversions/MEMORY/pattern_one~20260801.md", page("pattern_one"));
    const store = new FakeStore();

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.classified).toBe(1);
    expect(store.keys()).toEqual(["pattern_one"]);
  });

  it("deletes a row whose file is gone when the marker has cleared it", async () => {
    await writeMarker(["pattern_orphan"]);
    const store = new FakeStore([{ key: "pattern_orphan", type: "pattern" }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual(["pattern_orphan"]);
    expect(store.keys()).toEqual([]);
  });

  it("holds a row the marker has not cleared — the Worker-write window", async () => {
    // Written through the Worker, reconciler has not run yet, so the file is
    // legitimately absent. Deleting it here would destroy the memory.
    await writeMarker(["something_else"]);
    const store = new FakeStore([{ key: "pattern_fresh", type: "pattern" }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(result.heldForReconciler).toEqual(["pattern_fresh"]);
    expect(store.keys()).toEqual(["pattern_fresh"]);
  });

  it("deletes nothing when the marker is missing", async () => {
    await writeMarker(null);
    const store = new FakeStore([{ key: "pattern_orphan", type: "pattern" }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(store.keys()).toEqual(["pattern_orphan"]);
    expect(result.warning).toContain("absence-deletion disabled");
  });

  it("deletes nothing when the marker is corrupt", async () => {
    await writeMarker("corrupt");
    const store = new FakeStore([{ key: "pattern_orphan", type: "pattern" }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(store.keys()).toEqual(["pattern_orphan"]);
    expect(result.warning).toContain("absence-deletion disabled");
  });

  it("never absence-deletes an untyped row, even when the marker names it", async () => {
    // A row with no type never had a mirror file, so its absence from disk is
    // not evidence of anything.
    await writeMarker(["untyped_row"]);
    const store = new FakeStore([{ key: "untyped_row", type: null }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(result.untypedRows).toBe(1);
    expect(store.keys()).toEqual(["untyped_row"]);
  });

  it("refreshes a row whose file body has changed", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one", "pattern", "Edited on disk."));
    const store = new FakeStore([{ key: "pattern_one", type: "pattern", content: "Stale." }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.upserted).toBe(1);
    expect(store.rows[0].content.trim()).toBe("Edited on disk.");
  });

  it("leaves a row alone when its file already matches", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one", "pattern", "Same."));
    const store = new FakeStore([{ key: "pattern_one", type: "pattern", content: "Same." }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.unchanged).toBe(1);
    expect(result.upserted).toBe(0);
  });

  it("matches a row to its file through the mirror's own naming rule", async () => {
    // The row's key is not the file name. fileNameFor prefixes the type and
    // slugifies, so `homelab/dns` mirrors to `reference_dns.md`. Matching by
    // key alone would create a duplicate row and orphan the original.
    await writePage("MEMORY/reference_dns.md", page("reference_dns", "reference", "DNS notes."));
    await writeMarker(["homelab/dns"]);
    const store = new FakeStore([{ key: "homelab/dns", type: "reference", content: "Old." }]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(store.keys()).toEqual(["homelab/dns"]);
    expect(store.rows[0].content.trim()).toBe("DNS notes.");
  });

  it("does not churn a page whose frontmatter name differs from its filename", async () => {
    // The regression the acceptance run caught. 12 of the example vault's 40
    // memory pages carry a hyphenated frontmatter `name` that does not match
    // their underscored filename. Keying new rows on `name` while matching
    // existing rows through the mirror's slugify rule made every one of them
    // delete and recreate itself on every run — 128 needless deletions a run,
    // invisible because the net row count never moved.
    await writePage(
      "MEMORY/pattern_forge_notes.md",
      `---\nname: pattern-forge-notes\ndescription: fixture\ntype: pattern\n---\n\nGotchas.\n`
    );
    const store = new FakeStore();

    const first = await reindexFromDisk({ store });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.upserted).toBe(1);
    // Keyed by the stem, which is the form that round-trips.
    expect(store.keys()).toEqual(["pattern_forge_notes"]);

    // Marker names it, so a mismatched second pass would be free to delete it.
    await writeMarker(["pattern_forge_notes"]);

    const second = await reindexFromDisk({ store });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.deleted).toEqual([]);
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(store.deletes).toEqual([]);
    expect(store.keys()).toEqual(["pattern_forge_notes"]);
  });

  it("matches a pre-existing row keyed by the hyphenated frontmatter name", async () => {
    // Rows already in the store may be keyed on either form. Neither may be
    // orphaned into a duplicate by the rebuild.
    await writePage(
      "MEMORY/pattern_forge_notes.md",
      `---\nname: pattern-forge-notes\ndescription: fixture\ntype: pattern\n---\n\nGotchas.\n`
    );
    await writeMarker(["pattern-forge-notes"]);
    const store = new FakeStore([
      { key: "pattern-forge-notes", type: "pattern", content: "Stale." },
    ]);

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toEqual([]);
    expect(store.keys()).toEqual(["pattern-forge-notes"]);
    expect(store.rows[0].content.trim()).toBe("Gotchas.");
  });

  it("changes nothing on a dry run", async () => {
    await writePage("MEMORY/pattern_new.md", page("pattern_new"));
    await writeMarker(["pattern_orphan"]);
    const store = new FakeStore([{ key: "pattern_orphan", type: "pattern" }]);

    const result = await reindexFromDisk({ store, dryRun: true });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dryRun).toBe(true);
    expect(result.upserted).toBe(1);
    expect(result.deleted).toEqual(["pattern_orphan"]);
    // Reported, not performed.
    expect(store.keys()).toEqual(["pattern_orphan"]);
    expect(store.deletes).toEqual([]);
  });

  it("reports a page with no frontmatter type as unclassified rather than failing", async () => {
    await writePage("MEMORY/pattern_one.md", page("pattern_one"));
    await writePage("01.WIKI/quickstart.md", page("quickstart", "Reference"));
    await writePage("README.md", "# No frontmatter at all\n");
    const store = new FakeStore();

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scanned).toBe(3);
    expect(result.classified).toBe(1);
    expect(store.keys()).toEqual(["pattern_one"]);
  });

  it("fails rather than guessing when the vault is not a git repository", async () => {
    const bare = await mkdtemp(path.join(tmpdir(), "reindex-nogit-"));
    process.env.CAIRN_VAULT_PATH = bare;
    try {
      const result = await reindexFromDisk({ store: new FakeStore() });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("not a git repository");
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });
});
