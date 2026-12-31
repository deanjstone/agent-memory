// Real-filesystem, real-git round-trip tests for the store→files reconciler
// (ADR-005, argus#322). Same harness as contextMirror.test.ts: a throwaway temp
// vault with a local bare "origin" so `git push` has somewhere to go — never
// ~/cairn. The store is a fake implementing only the two methods the
// reconciler needs, so nothing here talks to Supabase, D1 or the Worker.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import { mirrorFileNameFor, writeContextMirror } from "../../src/services/contextMirror.js";
import { reconcileLogLines } from "../../src/services/reconcileLog.js";
import type { Memory, MemoryType, TombstonedMemory } from "../../src/types.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import { readFrontmatter } from "../../src/utils/frontmatter.js";

const execFileAsync = promisify(execFile);

// Every test here spawns real git (init, clone, commit, push). On a loaded
// self-hosted runner one took 33.6s against the 30s project default while its
// neighbours took 8-9s (memory-mcp#11). 90s covers that load; a real deadlock
// still fails, only later.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let vaultDir: string;
let remoteDir: string;
let stateFile: string;
let stateDir: string;
let prevVaultPath: string | undefined;
let prevStateFile: string | undefined;
let heartbeatFile: string;
let prevHeartbeatFile: string | undefined;

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function commitCount(cwd: string, ref = "HEAD"): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", ref], { cwd });
  return Number(stdout.trim());
}

async function revParse(cwd: string, ref: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", ref], { cwd });
  return stdout.trim();
}

function memoryFile(name: string): string {
  return path.join(vaultDir, "MEMORY", name);
}

async function readIfPresent(filePath: string): Promise<string | null> {
  return readFile(filePath, "utf8").catch(() => null);
}

// Minimal in-memory stand-in for the store. Soft-deletes rather than dropping
// rows, because that is what memory_forget does and the distinction is the
// whole of ADR-006: a tombstone authorises deleting a file, a row that is
// merely absent never does.
class FakeStore {
  rows: Memory[] = [];
  tombstones: TombstonedMemory[] = [];
  upserts: { key: string; tags: string[] }[] = [];
  // The `since` of every tombstone listing, so a test can see a full rescan.
  tombstoneQueries: (string | null)[] = [];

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
      created_at: r.created_at ?? "2026-08-27T00:00:00.000Z",
      updated_at: r.updated_at ?? "2026-08-27T00:00:00.000Z",
      content_hash: r.content_hash ?? null,
      applies_to: r.applies_to ?? null,
      status: r.status ?? null,
      stale_after: r.stale_after ?? null,
      superseded_by: r.superseded_by ?? null,
      superseded_at: r.superseded_at ?? null,
    };
    this.rows.push(row);
    return row;
  }

  // What memory_forget does: set deleted_at, leave the row. The hash carried
  // onto the tombstone is the body the store last recorded, which is what the
  // reconciler checks the file against before deleting it.
  // Defaults to now: a real tombstone postdates the commits that put its page
  // in the vault, and the reconciler refuses one that does not (argus#720).
  async forget(key: string, deletedAt = new Date().toISOString()): Promise<void> {
    const row = this.rows.find((r) => r.key === key);
    if (!row) throw new Error(`no such row: ${key}`);
    this.rows = this.rows.filter((r) => r.key !== key);
    this.tombstones.push({
      key: row.key,
      type: row.type,
      deleted_at: deletedAt,
      content: row.content,
      content_hash: row.content_hash ?? (await hashMemoryBody(row.content)),
    });
  }

  async getTombstonedMemories(since: string | null, limit = 1000): Promise<TombstonedMemory[]> {
    this.tombstoneQueries.push(since);
    return this.tombstones
      .filter((t) => since === null || t.deleted_at >= since)
      .sort((a, b) => a.deleted_at.localeCompare(b.deleted_at))
      .slice(0, limit);
  }

  async getAllMemories(limit = 1000): Promise<Memory[]> {
    return this.rows.slice(0, limit).map((r) => ({ ...r, tags: [...r.tags] }));
  }

  async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null> {
    const row = this.rows.find((memory) => memory.key === key);
    if (!row || row.updated_at !== expectedUpdatedAt) return null;
    this.upserts.push({ key, tags: [...tags] });
    row.tags = [...tags];
    return { ...row, tags: [...row.tags] };
  }

  async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType): Promise<Memory> {
    this.upserts.push({ key, tags: [...tags] });
    const contentHash = await hashMemoryBody(content);
    const existing = this.rows.find((r) => r.key === key);
    if (!existing) return this.add({ key, content, tags, type, content_hash: contentHash });
    existing.content = content;
    existing.tags = [...tags];
    existing.content_hash = contentHash;
    if (type !== undefined) existing.type = type;
    return { ...existing, tags: [...existing.tags] };
  }
}

describe("contextReconciler", () => {
  beforeEach(async () => {
    vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-vault-"));
    remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-remote-"));
    stateDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-state-"));
    stateFile = path.join(stateDir, "context-reconcile-state.json");

    await git(remoteDir, ["init", "--bare", "-q"]);

    await git(vaultDir, ["init", "-q", "-b", "main"]);
    await git(vaultDir, ["config", "user.email", "test@example.com"]);
    await git(vaultDir, ["config", "user.name", "Test"]);
    await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "init"]);
    await git(vaultDir, ["remote", "add", "origin", remoteDir]);
    await git(vaultDir, ["push", "-q", "-u", "origin", "main"]);

    prevVaultPath = process.env.CAIRN_VAULT_PATH;
    prevStateFile = process.env.CAIRN_RECONCILE_STATE_FILE;
    process.env.CAIRN_VAULT_PATH = vaultDir;
    process.env.CAIRN_RECONCILE_STATE_FILE = stateFile;
    // Never the real ~/.argus: the heartbeat default lives outside the vault.
    heartbeatFile = path.join(stateDir, "memory-reconcile-heartbeat.json");
    prevHeartbeatFile = process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
    process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = heartbeatFile;
  });

  afterEach(async () => {
    if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVaultPath;
    if (prevStateFile === undefined) delete process.env.CAIRN_RECONCILE_STATE_FILE;
    else process.env.CAIRN_RECONCILE_STATE_FILE = prevStateFile;
    if (prevHeartbeatFile === undefined) delete process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
    else process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = prevHeartbeatFile;
    await rm(vaultDir, { recursive: true, force: true });
    await rm(remoteDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  });

  it("materialises a mirror file for a row the store has but disk does not", async () => {
    const store = new FakeStore([
      { key: "worker/first-write", content: "Written through the Worker.", type: "pattern" },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.committed).toBe(true);

    const file = await readFile(memoryFile("pattern_first_write.md"), "utf8");
    expect(file).toContain("Written through the Worker.");
    expect(file).toContain("type: pattern");

    expect(await readdir(path.join(vaultDir, "MEMORY"))).toEqual(["pattern_first_write.md"]);
    expect(await readFile(path.join(vaultDir, "MEMORY.md"), "utf8")).toBe("# Memory Index\n");
  });

  it("ignores the old CONTEXT_ state and heartbeat env names", async () => {
    const oldState = path.join(stateDir, "old-state.json");
    const oldHeartbeat = path.join(stateDir, "old-heartbeat.json");
    const prevCairnState = process.env.CAIRN_RECONCILE_STATE_FILE;
    const prevCairnHeartbeat = process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
    const prevOldState = process.env.CONTEXT_RECONCILE_STATE_FILE;
    const prevOldHeartbeat = process.env.CONTEXT_RECONCILE_HEARTBEAT_FILE;
    delete process.env.CAIRN_RECONCILE_STATE_FILE;
    delete process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
    process.env.CONTEXT_RECONCILE_STATE_FILE = oldState;
    process.env.CONTEXT_RECONCILE_HEARTBEAT_FILE = oldHeartbeat;
    try {
      const store = new FakeStore([{ key: "worker/first-write", content: "Written.", type: "pattern" }]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      expect(await readIfPresent(oldState)).toBeNull();
      expect(await readIfPresent(oldHeartbeat)).toBeNull();
      expect(await readIfPresent(path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json"))).not.toBeNull();
    } finally {
      if (prevCairnState === undefined) delete process.env.CAIRN_RECONCILE_STATE_FILE;
      else process.env.CAIRN_RECONCILE_STATE_FILE = prevCairnState;
      if (prevCairnHeartbeat === undefined) delete process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
      else process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = prevCairnHeartbeat;
      if (prevOldState === undefined) delete process.env.CONTEXT_RECONCILE_STATE_FILE;
      else process.env.CONTEXT_RECONCILE_STATE_FILE = prevOldState;
      if (prevOldHeartbeat === undefined) delete process.env.CONTEXT_RECONCILE_HEARTBEAT_FILE;
      else process.env.CONTEXT_RECONCILE_HEARTBEAT_FILE = prevOldHeartbeat;
    }
  });

  it("carries a row's applies_to scopes into the mirror frontmatter", async () => {
    const store = new FakeStore([
      {
        key: "worker/scoped",
        content: "Scoped to two machines.",
        type: "pattern",
        applies_to: ["wsl2", "homelab"],
      },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_scoped.md"), "utf8");
    expect(file).toContain("applies_to:\n  - wsl2\n  - homelab\n");
  });

  it("carries lifecycle fields from the store into mirror frontmatter", async () => {
    const store = new FakeStore([{
      key: "worker/superseded",
      content: "Old knowledge.",
      type: "fact",
      status: "superseded",
      stale_after: "2026-12-01",
      superseded_by: "fact_new",
      superseded_at: "2026-12-01T12:00:00Z",
    }]);

    const result = await reconcileContextMirror({ service: store });
    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("fact_superseded.md"), "utf8");
    const frontmatter = readFrontmatter(file);
    expect(frontmatter.scalar("status")).toBe("superseded");
    expect(frontmatter.scalar("stale_after")).toBe("\"2026-12-01\"");
    expect(frontmatter.scalar("superseded_by")).toBe("fact_new");
    expect(frontmatter.scalar("superseded_at")).toBe("2026-12-01T12:00:00Z");
  });

  it("emits no applies_to key for a row that carries no scopes", async () => {
    const store = new FakeStore([
      { key: "worker/unscoped", content: "No scopes.", type: "pattern" },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_unscoped.md"), "utf8");
    expect(file).not.toContain("applies_to");
  });

  it("does not strip applies_to from a file it rewrites for an unrelated change", async () => {
    const store = new FakeStore([
      {
        key: "worker/scoped-edit",
        content: "First body.",
        type: "pattern",
        applies_to: ["wsl2"],
      },
    ]);
    await reconcileContextMirror({ service: store });

    store.rows[0].content = "Second body.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_scoped_edit.md"), "utf8");
    expect(file).toContain("Second body.");
    expect(file).toContain("applies_to:\n  - wsl2\n");
  });

  it("records that a reconciled write carries no update reason (context#214)", async () => {
    // Worker writes reach the vault through the store, which has no reason
    // column. Say so in the commit rather than leaving the why silently absent.
    const store = new FakeStore([{ key: "worker/no-reason", content: "Body.", type: "pattern" }]);
    await reconcileContextMirror({ service: store });
    const { stdout } = await execFileAsync("git", ["log", "-1", "--format=%B", "origin/main"], { cwd: vaultDir });
    expect(stdout).toContain("\n\nreason: (not supplied — Worker write)");
  });

  it("makes exactly one commit per run, not one per memory", async () => {
    const store = new FakeStore([
      { key: "a/one", type: "pattern" },
      { key: "b/two", type: "decision" },
      { key: "c/three", type: "reference" },
    ]);

    const before = await commitCount(vaultDir);
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(3);
    expect(await commitCount(vaultDir)).toBe(before + 1);
  });

  it("pushes the single commit to origin/main", async () => {
    const store = new FakeStore([{ key: "pushed/row", type: "fact" }]);

    await reconcileContextMirror({ service: store });

    expect(await revParse(remoteDir, "main")).toBe(await revParse(vaultDir, "main"));
  });

  // Publish, then reveal (argus#437): the run is committed and pushed from a
  // scratch worktree first, so the live vault — the tree Syncthing replicates —
  // never holds reconciler output that is not already on origin.
  it("leaves the live vault clean and at origin's tip after a writing run", async () => {
    const rowId = "published/row";
    const store = new FakeStore([{ key: rowId, type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
    expect(stdout).toBe("");
    expect(await revParse(vaultDir, "HEAD")).toBe(await revParse(remoteDir, "main"));
  });

  it("never touches the live vault when the push fails", async () => {
    await git(vaultDir, ["remote", "set-url", "origin", path.join(remoteDir, "gone")]);
    const headBefore = await revParse(vaultDir, "HEAD");
    const rowId = "unpublished/row";
    const store = new FakeStore([{ key: rowId, type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(false);
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
    expect(stdout).toBe("");
    expect(await revParse(vaultDir, "HEAD")).toBe(headBefore);
    expect(await readIfPresent(memoryFile("pattern_row.md"))).toBeNull();
  });

  it("stamps a default source: tag on a row that arrives without one, and leaves tagged rows alone", async () => {
    const store = new FakeStore([
      { key: "worker/untagged-one", type: "pattern", tags: ["homelab"] },
      { key: "worker/tagged-two", type: "pattern", tags: ["source:vault-agent"] },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stamped).toBe(1);
    expect(store.upserts).toHaveLength(1);
    expect(store.upserts[0].key).toBe("worker/untagged-one");
    expect(store.upserts[0].tags).toContain("source:unknown");
    expect(store.upserts[0].tags).toContain("homelab");

    const tagged = store.rows.find((r) => r.key === "worker/tagged-two");
    expect(tagged?.tags).toEqual(["source:vault-agent"]);
  });

  it("does not replace a concurrent memory update when its mirror write failed", async () => {
    await mkdir(path.join(vaultDir, "scripts"), { recursive: true });
    const checkScript = path.join(vaultDir, "scripts", "check.sh");
    await writeFile(
      checkScript,
      "#!/usr/bin/env bash\nif grep -R -q BADLINK MEMORY; then echo wikilink-unresolved; exit 1; fi\nexit 0\n"
    );
    await chmod(checkScript, 0o755);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "add test vault check"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const store = new FakeStore([
      {
        key: "aquila/concurrent-update",
        content: "The older store text.",
        type: "pattern",
        tags: [],
      },
    ]);
    await writeContextMirror({
      type: "pattern",
      key: "aquila/concurrent-update",
      content: "The older store text.",
    });
    const getAllMemories = store.getAllMemories.bind(store);
    let concurrentWriteSimulated = false;

    store.getAllMemories = async (limit) => {
      const snapshot = await getAllMemories(limit);
      if (concurrentWriteSimulated) return snapshot;
      concurrentWriteSimulated = true;

      const current = store.rows.find((row) => row.key === "aquila/concurrent-update");
      if (!current) throw new Error("expected the memory row to exist");

      // memory_remember committed this newer store value after the reconcile
      // snapshot, but its vault mirror failed, leaving the older page on disk.
      current.content = "The newer memory_remember text. BADLINK";
      current.tags = ["source:claude-code"];
      current.content_hash = await hashMemoryBody(current.content);
      current.updated_at = "2026-12-04T06:44:49.000Z";
      return snapshot;
    };

    const result = await reconcileContextMirror({ service: store });
    const mirrorResult = await writeContextMirror({
      type: "pattern",
      key: "aquila/concurrent-update",
      content: "The newer memory_remember text. BADLINK",
    });

    expect(result.ok).toBe(true);
    expect(mirrorResult.ok).toBe(false);
    expect(store.rows[0]?.content).toBe("The newer memory_remember text. BADLINK");
  });

  it("never restamps a row the write path already gave a real source (argus#377)", async () => {
    const store = new FakeStore([
      { key: "stdio/deliberate", type: "pattern", tags: ["homelab", "source:claude-code"] },
      { key: "remote/connector", type: "pattern", tags: ["source:remote-mcp"] },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stamped).toBe(0);
    expect(store.upserts).toHaveLength(0);
    expect(store.rows.find((r) => r.key === "stdio/deliberate")?.tags).toEqual(["homelab", "source:claude-code"]);
  });

  it("reconciles a deletion: removes the orphaned mirror file", async () => {
    const store = new FakeStore([
      { key: "worker/doomed-entry", content: "About to be forgotten.", type: "pattern" },
      { key: "worker/surviving-entry", content: "Still here.", type: "pattern" },
    ]);

    await reconcileContextMirror({ service: store });
    expect(await readIfPresent(memoryFile("pattern_doomed_entry.md"))).not.toBeNull();

    // memory_forget through the Worker soft-deletes the row and leaves the
    // file — the orphan this leg exists to clean up.
    await store.forget("worker/doomed-entry");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(1);

    expect(await readIfPresent(memoryFile("pattern_doomed_entry.md"))).toBeNull();
    expect(await readIfPresent(memoryFile("pattern_surviving_entry.md"))).not.toBeNull();
  });

  // Publish, then reveal (argus#437): the run is committed in a scratch
  // worktree and pushed to main from there, so a vault checked out on another
  // branch no longer strands reconciler output off main. The branch itself is
  // left exactly as it was, and the warning says so.
  it("publishes to main from a vault on another branch, leaves the branch alone, and says so", async () => {
    await git(vaultDir, ["checkout", "-q", "-b", "some-feature"]);
    const branchBefore = await revParse(vaultDir, "HEAD");
    const remoteBefore = await revParse(remoteDir, "main");
    const store = new FakeStore([{ key: "branch/guard", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.committed).toBe(true);
    expect(result.warning).toMatch(/some-feature/);

    expect(await revParse(remoteDir, "main")).not.toBe(remoteBefore);
    expect(await revParse(vaultDir, "HEAD")).toBe(branchBefore);
    expect(await readIfPresent(memoryFile("pattern_guard.md"))).toBeNull();
  });

  // argus#429: a run against a vault left mid-rebase wrote 40 files and
  // committed them onto the detached HEAD. Refusing at commit time would still
  // leave those writes, and an advanced marker, dirty on disk — so the run
  // refuses before it touches anything.
  it("refuses to run on a detached HEAD, writing nothing", async () => {
    await git(vaultDir, ["checkout", "-q", "--detach"]);
    const before = await revParse(vaultDir, "HEAD");
    const store = new FakeStore([{ key: "detached/row", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/detached/);
    expect(await readIfPresent(memoryFile("pattern_row.md"))).toBeNull();
    expect(await readIfPresent(stateFile)).toBeNull();
    expect(await revParse(vaultDir, "HEAD")).toBe(before);
  });

  it("refuses to run while a rebase is in progress, writing nothing", async () => {
    await writeFile(path.join(vaultDir, "conflict.txt"), "base\n");
    await git(vaultDir, ["add", "conflict.txt"]);
    await git(vaultDir, ["commit", "-q", "-m", "base"]);
    await git(vaultDir, ["checkout", "-q", "-b", "side"]);
    await writeFile(path.join(vaultDir, "conflict.txt"), "side\n");
    await git(vaultDir, ["commit", "-q", "-am", "side"]);
    await git(vaultDir, ["checkout", "-q", "main"]);
    await writeFile(path.join(vaultDir, "conflict.txt"), "main\n");
    await git(vaultDir, ["commit", "-q", "-am", "main"]);
    await expect(git(vaultDir, ["rebase", "side"])).rejects.toThrow();
    const store = new FakeStore([{ key: "rebasing/row", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/rebase in progress/);
    expect(await readIfPresent(memoryFile("pattern_row.md"))).toBeNull();
    expect(await readIfPresent(stateFile)).toBeNull();
  });

  it("is idempotent: a second run over an unchanged store writes nothing and makes no commit", async () => {
    const store = new FakeStore([{ key: "stable/row", type: "pattern" }]);

    await reconcileContextMirror({ service: store });
    const afterFirst = await commitCount(vaultDir);

    const second = await reconcileContextMirror({ service: store });

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.written).toBe(0);
    expect(second.deleted).toBe(0);
    expect(second.committed).toBe(false);
    expect(await commitCount(vaultDir)).toBe(afterFirst);
  });

  it("only considers rows updated at or after the durable marker", async () => {
    const store = new FakeStore([{ key: "worker/at-marker", type: "pattern", updated_at: "2026-08-01T00:00:00.000Z" }]);
    await reconcileContextMirror({ service: store });

    // A row written before the marker but only now appearing on disk-less
    // clients is still skipped — the marker, not file presence, drives scanning.
    store.add({ key: "worker/before-marker", type: "pattern", updated_at: "2026-07-01T00:00:00.000Z" });
    store.add({ key: "worker/after-marker", type: "pattern", updated_at: "2026-08-20T00:00:00.000Z" });

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(1);
    expect(await readIfPresent(memoryFile("pattern_after_marker.md"))).not.toBeNull();
    expect(await readIfPresent(memoryFile("pattern_before_marker.md"))).toBeNull();
  });

  it("updates a page the filing agent moved out of MEMORY in place, without writing a second copy", async () => {
    const moved = path.join(vaultDir, "06.REFERENCE", "pattern_moved_row.md");
    await mkdir(path.dirname(moved), { recursive: true });
    await writeFile(
      moved,
      "---\nname: pattern_moved_row\ndescription: moved\ntype: pattern\n---\n\nOriginal body.\n",
      "utf8"
    );
    // Committed, because page resolution is a `git grep`: an untracked fixture
    // would be invisible and the test would pass for the wrong reason.
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "file pattern_moved_row.md"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const store = new FakeStore([
      { key: "pattern_moved_row", content: "Updated through the Worker.", type: "pattern" },
    ]);
    const result = await reconcileContextMirror({ service: store });
    expect(result.ok).toBe(true);

    expect(await readFile(moved, "utf8")).toContain("Updated through the Worker.");
    expect(await readIfPresent(memoryFile("pattern_moved_row.md"))).toBeNull();
  });

  it("skips rows with no type — those have no mirror file by design", async () => {
    const store = new FakeStore([{ key: "typeless/row", type: null }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(0);
    expect(result.committed).toBe(false);
  });

  it("still reconciles deletions when the write listing is truncated", async () => {
    const store = new FakeStore([
      { key: "kept/one", type: "pattern" },
      { key: "kept/two", type: "pattern" },
      { key: "kept/three", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });
    await store.forget("kept/two");

    // Deletion is driven by tombstones, not by what is missing from the write
    // listing, so a truncated listing can no longer be mistaken for a set of
    // forgotten rows. Under the old absence rule this run would have deleted
    // whatever fell off the end.
    const result = await reconcileContextMirror({ service: store, storeLimit: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(1);
    expect(result.warning).toMatch(/truncat/i);
    expect(await readIfPresent(memoryFile("pattern_two.md"))).toBeNull();
    expect(await readIfPresent(memoryFile("pattern_one.md"))).not.toBeNull();
    expect(await readIfPresent(memoryFile("pattern_three.md"))).not.toBeNull();
  });

  it("never deletes a mirror file for a row that is merely absent, only for a tombstone", async () => {
    // The rule ADR-006 preserves. A row vanishing from the store is
    // indistinguishable from a store defect, and acting on it would cascade
    // into vault-wide file loss. Only an explicit deleted_at authorises a
    // delete, so dropping the row without tombstoning it must do nothing.
    const store = new FakeStore([
      { key: "worker/vanishes", content: "Dropped, not forgotten.", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });
    expect(await readIfPresent(memoryFile("pattern_vanishes.md"))).not.toBeNull();

    store.rows = [];

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(await readIfPresent(memoryFile("pattern_vanishes.md"))).not.toBeNull();
  });

  it("leaves a hand-created memory file alone — it belongs to no tombstone", async () => {
    const store = new FakeStore([{ key: "known/row", type: "pattern" }]);
    await reconcileContextMirror({ service: store });

    await writeFile(
      memoryFile("pattern_hand_written.md"),
      "---\nname: pattern_hand_written\ndescription: typed by a human\ntype: pattern\n---\n\nTyped by hand.\n"
    );

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(await readIfPresent(memoryFile("pattern_hand_written.md"))).not.toBeNull();
  });

  it("treats a tombstone with no matching file as satisfied, silently", async () => {
    // The ordinary case, not an edge case: a stdio memory_forget deletes the
    // file synchronously, so the reconciler meets that row with no file every
    // single time. Reporting it would make the normal path noisy.
    const store = new FakeStore([{ key: "already/gone", type: "pattern" }]);
    await store.forget("already/gone");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(result.refused).toEqual([]);
    expect(result.warning).toBeUndefined();
  });

  it("refuses a deletion when the file no longer hashes to what the store recorded", async () => {
    const store = new FakeStore([
      { key: "worker/edited", content: "The body the store knows.", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });

    // An edit made outside the sanctioned write path, then committed — so the
    // git-status check that guards writes sees nothing. Only the hash catches
    // it, which is the gap ADR-006 closes.
    await writeFile(
      memoryFile("pattern_edited.md"),
      "---\nname: pattern_edited\ndescription: d\ntype: pattern\n---\n\nSomebody rewrote this.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "hand edit"]);

    await store.forget("worker/edited");
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(result.refused.map((c) => c.reason)).toEqual(["hash-mismatch"]);
    expect(result.warning).toMatch(/refused/i);
    expect(await readIfPresent(memoryFile("pattern_edited.md"))).not.toBeNull();

    // Recorded in the marker, so an unresolved disagreement is inspectable
    // without a second state file.
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    expect(state.conflicts).toHaveLength(1);
    expect(state.conflicts[0].key).toBe("worker/edited");
  });

  it("refuses a deletion when a row carries no recorded hash", async () => {
    // A memory written before the column existed. ADR-006 makes a null hash a
    // refusal rather than a match, so it cannot be deleted unattended until it
    // is next written through a sanctioned path.
    const store = new FakeStore([
      { key: "legacy/row", content: "Predates the hash column.", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });

    const row = store.rows.find((r) => r.key === "legacy/row")!;
    row.content_hash = null;
    await store.forget("legacy/row");
    store.tombstones[0].content_hash = null;

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(result.refused.map((c) => c.reason)).toEqual(["hash-mismatch"]);
    expect(await readIfPresent(memoryFile("pattern_row.md"))).not.toBeNull();
  });

  it("refuses a deletion when more than one page claims the memory's name", async () => {
    const store = new FakeStore([
      { key: "worker/ambiguous", content: "One of two.", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });

    // context#155 lets a filing agent move memory anywhere, so two pages can
    // end up claiming one name. Deleting either could destroy the wrong one.
    const original = await readFile(memoryFile("pattern_ambiguous.md"), "utf8");
    await writeFile(path.join(vaultDir, "pattern_ambiguous_copy.md"), original);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "a second page claiming the name"]);

    await store.forget("worker/ambiguous");
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(result.refused.map((c) => c.reason)).toEqual(["ambiguous"]);
    expect(await readIfPresent(memoryFile("pattern_ambiguous.md"))).not.toBeNull();
    expect(await readIfPresent(path.join(vaultDir, "pattern_ambiguous_copy.md"))).not.toBeNull();
  });

  it("finds a memory page that has been moved out of MEMORY", async () => {
    // The lookup is by frontmatter name, not by a computed path, which is what
    // makes the reconciler survive context#174 moving files anywhere.
    const store = new FakeStore([
      { key: "worker/moved", content: "Filed elsewhere.", type: "pattern" },
    ]);
    await reconcileContextMirror({ service: store });

    const moved = path.join(vaultDir, "06.REFERENCE", "pattern_moved.md");
    await mkdir(path.dirname(moved), { recursive: true });
    await git(vaultDir, ["mv", path.relative(vaultDir, memoryFile("pattern_moved.md")), path.relative(vaultDir, moved)]);
    await git(vaultDir, ["commit", "-q", "-m", "filed by the filing agent"]);

    await store.forget("worker/moved");
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(1);
    expect(await readIfPresent(moved)).toBeNull();
  });

  // argus#720: a page tombstoned by a writer that could not see it, then moved
  // by the filing agent. The tombstone was older than the vault's last word on
  // the file, and the reconciler deleted it 8 minutes after it was filed.
  it("refuses a tombstone older than the vault's last commit to the page (argus#720)", async () => {
    const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();
    const commitAt = async (message: string, when: string): Promise<void> => {
      await git(vaultDir, ["add", "-A"]);
      await execFileAsync("git", ["commit", "-q", "-m", message], {
        cwd: vaultDir,
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      });
      await git(vaultDir, ["push", "-q", "origin", "main"]);
    };

    const body = "Written, then filed.";
    const written = memoryFile("preference_filed_late.md");
    await mkdir(path.dirname(written), { recursive: true });
    await writeFile(written, `---\nname: preference_filed_late\ndescription: d\ntype: preference\n---\n\n${body}\n`);
    await commitAt("memory: preference/preference_filed_late via memory_remember", minutesAgo(90));

    const store = new FakeStore([
      { key: "preference_filed_late", content: body, type: "preference", content_hash: await hashMemoryBody(body) },
    ]);
    await store.forget("preference_filed_late", minutesAgo(30));

    await mkdir(path.join(vaultDir, "06.REFERENCE"), { recursive: true });
    await git(vaultDir, ["mv", "MEMORY/preference_filed_late.md", "06.REFERENCE/preference_filed_late.md"]);
    await commitAt("memory: file 1 memory into 06.REFERENCE", minutesAgo(8));

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deleted).toBe(0);
    expect(result.refused.map((c) => [c.key, c.reason])).toEqual([["preference_filed_late", "touched-after-tombstone"]]);
    expect(await readIfPresent(path.join(vaultDir, "06.REFERENCE", "preference_filed_late.md"))).not.toBeNull();
  });

  it("still deletes a filed page whose tombstone came after the vault's last commit to it", async () => {
    const store = new FakeStore([{ key: "worker/filed-then-forgotten", content: "Gone.", type: "pattern" }]);
    await reconcileContextMirror({ service: store });

    await store.forget("worker/filed-then-forgotten", new Date(Date.now() + 60_000).toISOString());
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.refused).toEqual([]);
    expect(result.deleted).toBe(1);
    expect(await readIfPresent(memoryFile("pattern_filed_then_forgotten.md"))).toBeNull();
  });

  it("records the keys it reconciled, so the reindex knows which rows it may absence-delete", async () => {
    const store = new FakeStore([
      { key: "handshake/one", type: "pattern" },
      { key: "handshake/two", type: "pattern" },
    ]);

    await reconcileContextMirror({ service: store });

    const state = JSON.parse(await readFile(stateFile, "utf8"));
    expect(new Set(state.reconciledKeys)).toEqual(new Set(["handshake/one", "handshake/two"]));
  });

  it("writes its marker inside the vault and commits it", async () => {
    // ADR-006: a marker the reindex and CI cannot read cannot gate anything.
    // It used to resolve against the home directory.
    delete process.env.CAIRN_RECONCILE_STATE_FILE;
    const store = new FakeStore([{ key: "tracked/marker", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const inVault = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
    expect(await readIfPresent(inVault)).not.toBeNull();

    const { stdout } = await execFileAsync("git", ["ls-files", "--", ".claude/mcp-memory"], {
      cwd: vaultDir,
    });
    expect(stdout.trim()).toContain("context-reconcile-state.json");
  });

  it("does not commit on a quiet run, even though the marker's run time changed", async () => {
    // The marker is tracked, and lastRunAt advances every run. Committing
    // whenever its bytes differ would put a commit against CONTEXT on every
    // timer tick — the commit spam ADR-005 decision 4 exists to prevent,
    // arriving through the marker rather than through per-memory commits.
    delete process.env.CAIRN_RECONCILE_STATE_FILE;
    const store = new FakeStore([{ key: "quiet/row", type: "pattern" }]);

    await reconcileContextMirror({ service: store });
    const after = await commitCount(vaultDir);

    const result = await reconcileContextMirror({
      service: store,
      now: () => new Date("2027-01-01T00:00:00.000Z"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.committed).toBe(false);
    expect(await commitCount(vaultDir)).toBe(after);

    // argus#429: the marker used to carry lastRunAt, so every quiet run left
    // this tracked file dirty — and a dirty tracked file is what stopped
    // kb-sync merging. A quiet run now leaves the working tree clean.
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
    expect(stdout).toBe("");

    // The run is still recorded, in the per-machine heartbeat.
    const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8"));
    expect(heartbeat.lastRunAt).toBe("2027-01-01T00:00:00.000Z");
  });

  // argus#772. A stdio memory_remember writes and commits its own page, so the
  // next run finds the row already in step: 0 writes, 0 deletions, and only the
  // marker's cursor, reconciledKeys and mirroredBodyHashes move. Committing that
  // made 225 of the 233 reconcile commits in a week, each one a push to context.
  describe("a commit hook refusing one page (agent-memory#45)", () => {
    const leakyBody = "contact PII-MARKER-7 for the details";
    let hookDir: string;

    async function installRefusingHook(): Promise<void> {
      const hookFile = path.join(hookDir, "pre-commit");
      await writeFile(
        hookFile,
        "#!/bin/sh\nif git diff --cached -U0 | grep -q 'PII-MARKER-7'; then echo 'rule: pii-email' >&2; exit 1; fi\nexit 0\n"
      );
      await chmod(hookFile, 0o755);
    }

    async function remoteMemoryFiles(): Promise<string[]> {
      const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "main", "--", "MEMORY"], { cwd: remoteDir });
      return stdout.split("\n").filter(Boolean);
    }

    async function readState(): Promise<{ conflicts: { key: string; reason: string }[]; mirroredBodyHashes: Record<string, string> }> {
      return JSON.parse(await readFile(stateFile, "utf8"));
    }

    beforeEach(async () => {
      hookDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-hooks-"));
      await installRefusingHook();
      await git(vaultDir, ["config", "core.hooksPath", hookDir]);
    });

    afterEach(async () => {
      await rm(hookDir, { recursive: true, force: true });
    });

    it("holds back the refused page, commits and pushes the rest, and says which rule refused it", async () => {
      const store = new FakeStore([
        { key: "clean/one", type: "pattern", content: "clean body one" },
        { key: "leaky/two", type: "decision", content: leakyBody },
        { key: "clean/three", type: "reference", content: "clean body three" },
      ]);
      const before = await commitCount(vaultDir);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(2);
      expect(await commitCount(vaultDir)).toBe(before + 1);
      expect(await revParse(remoteDir, "main")).toBe(await revParse(vaultDir, "main"));
      const files = await remoteMemoryFiles();
      expect(files).toContain(path.posix.join("MEMORY", mirrorFileNameFor("pattern", "clean/one")));
      expect(files).toContain(path.posix.join("MEMORY", mirrorFileNameFor("reference", "clean/three")));
      expect(files).not.toContain(path.posix.join("MEMORY", mirrorFileNameFor("decision", "leaky/two")));

      const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8")) as { refusals: { key: string; reason: string; detail: string }[] };
      const refusal = heartbeat.refusals.find((entry) => entry.key === "leaky/two");
      expect(refusal?.reason).toBe("commit-refused");
      expect(refusal?.detail).toContain("rule pii-email");
      expect(JSON.stringify(heartbeat)).not.toContain("PII-MARKER-7");
      expect(result.warning).toContain("held out of the commit");

      const state = await readState();
      expect(state.mirroredBodyHashes["leaky/two"]).toBeUndefined();
      expect(state.conflicts.map((conflict) => conflict.key)).toContain("leaky/two");
    });

    it("holds a page that links to the held page too, so main never carries a link to nothing", async () => {
      const store = new FakeStore([
        { key: "worker/target", type: "pattern", content: leakyBody, updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/linker", type: "pattern", content: "Relates to [Target](pattern_target.md).", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/clean", type: "pattern", content: "Plain body.", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      const files = await remoteMemoryFiles();
      expect(files).toContain(path.posix.join("MEMORY", "pattern_clean.md"));
      expect(files).not.toContain(path.posix.join("MEMORY", "pattern_target.md"));
      expect(files).not.toContain(path.posix.join("MEMORY", "pattern_linker.md"));
      const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8")) as { refusals: { key: string; reason: string }[] };
      expect(heartbeat.refusals.find((entry) => entry.key === "worker/target")?.reason).toBe("commit-refused");
      expect(heartbeat.refusals.find((entry) => entry.key === "worker/linker")?.reason).toBe("dangling-link");
    });

    it("retries the held page on later runs, and writes it once the hook passes", async () => {
      const store = new FakeStore([
        { key: "clean/one", type: "pattern", content: "clean body one" },
        { key: "leaky/two", type: "decision", content: leakyBody },
      ]);
      await reconcileContextMirror({ service: store });

      const second = await reconcileContextMirror({ service: store });
      expect(second.ok).toBe(true);
      const heartbeatStill = JSON.parse(await readFile(heartbeatFile, "utf8")) as { refusals: { key: string }[] };
      expect(heartbeatStill.refusals.map((entry) => entry.key)).toContain("leaky/two");
      expect(await remoteMemoryFiles()).not.toContain(path.posix.join("MEMORY", mirrorFileNameFor("decision", "leaky/two")));

      await git(vaultDir, ["config", "--unset", "core.hooksPath"]);
      const third = await reconcileContextMirror({ service: store });

      expect(third.ok).toBe(true);
      expect(await remoteMemoryFiles()).toContain(path.posix.join("MEMORY", mirrorFileNameFor("decision", "leaky/two")));
      const heartbeatAfter = JSON.parse(await readFile(heartbeatFile, "utf8")) as { refusals: unknown[] };
      expect(heartbeatAfter.refusals).toEqual([]);
    });
  });

  describe("bookkeeping-only runs (argus#772)", () => {
    async function headMessage(): Promise<string> {
      const { stdout } = await execFileAsync("git", ["log", "-1", "--format=%B", "main"], { cwd: remoteDir });
      return stdout;
    }

    async function stdioRemember(store: FakeStore, key: string, content: string, updatedAt: string): Promise<void> {
      await writeContextMirror({ type: "pattern", key, content });
      await store.upsertMemory(key, content, ["source:stdio"], "pattern");
      const row = store.rows.find((r) => r.key === key);
      if (row) row.updated_at = updatedAt;
    }

    beforeEach(() => {
      delete process.env.CAIRN_RECONCILE_STATE_FILE;
    });

    it("makes no commit when a run only advances the marker past rows already in step", async () => {
      const store = new FakeStore([
        { key: "worker/first", type: "pattern", tags: ["source:worker"], updated_at: "2026-10-17T00:00:00.000Z" },
      ]);
      const first = await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T00:20:00.000Z") });
      expect(first.ok && first.committed).toBe(true);

      await stdioRemember(store, "stdio/later", "written by memory_remember", "2026-10-17T03:00:00.000Z");
      const markerPath = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
      const markerBefore = await readFile(markerPath, "utf8");
      const remoteTip = await revParse(remoteDir, "main");

      const result = await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T03:20:00.000Z") });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.committed).toBe(false);
      expect(await revParse(remoteDir, "main")).toBe(remoteTip);
      expect(await readFile(markerPath, "utf8")).toBe(markerBefore);
      const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
      expect(stdout).toBe("");
    });

    it("carries the deferred bookkeeping in the next commit that writes", async () => {
      const store = new FakeStore([
        { key: "worker/first", type: "pattern", tags: ["source:worker"], updated_at: "2026-10-17T00:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T00:20:00.000Z") });
      await stdioRemember(store, "stdio/later", "written by memory_remember", "2026-10-17T03:00:00.000Z");
      await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T03:20:00.000Z") });

      store.add({ key: "worker/second", type: "pattern", tags: ["source:worker"], updated_at: "2026-10-17T04:00:00.000Z" });
      const result = await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T04:20:00.000Z") });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(1);
      expect(result.committed).toBe(true);
      // A commit that writes a page is not bookkeeping: context's lint and
      // Supabase sync still see it.
      expect(await headMessage()).not.toContain("[skip ci]");
      const markerPath = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      expect(marker.reconciledKeys).toEqual(expect.arrayContaining(["worker/first", "stdio/later", "worker/second"]));
      expect(marker.mirroredBodyHashes["stdio/later"]).toBe(await hashMemoryBody("written by memory_remember"));
      expect(marker.lastUpdatedAt).toBe("2026-10-17T04:00:00.000Z");
    });

    it("commits deferred bookkeeping once the cursor is a day behind, marked [skip ci]", async () => {
      const store = new FakeStore([
        { key: "worker/first", type: "pattern", tags: ["source:worker"], updated_at: "2026-10-17T00:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T00:20:00.000Z") });
      await stdioRemember(store, "stdio/later", "written by memory_remember", "2026-10-17T03:00:00.000Z");

      const result = await reconcileContextMirror({ service: store, now: () => new Date("2026-10-18T00:20:00.000Z") });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(0);
      expect(result.committed).toBe(true);
      const message = await headMessage();
      expect(message).toContain("[skip ci]");
      expect(message).toMatch(/^memory: reconcile 0 write\(s\), 0 deletion\(s\)/);
      const { stdout } = await execFileAsync("git", ["show", "--name-only", "--format=", "main"], { cwd: remoteDir });
      expect(stdout.trim()).toBe(".claude/mcp-memory/context-reconcile-state.json");
      const markerPath = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      expect(marker.reconciledKeys).toContain("stdio/later");
      expect(marker.lastUpdatedAt).toBe("2026-10-17T03:00:00.000Z");
    });

    it("still commits a new refusal at once, marked [skip ci]", async () => {
      const store = new FakeStore([
        { key: "worker/first", type: "pattern", tags: ["source:worker"], updated_at: "2026-10-17T00:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T00:20:00.000Z") });
      // A hand edit the store never saw, committed in the vault.
      await writeFile(
        memoryFile("pattern_first.md"),
        "---\nname: pattern_first\ndescription: curated\ntype: pattern\n---\n\nA body the store never received.\n"
      );
      await git(vaultDir, ["commit", "-q", "-am", "hand edit"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      const row = store.rows.find((r) => r.key === "worker/first");
      if (row) {
        row.content = "store moved on";
        row.content_hash = await hashMemoryBody("store moved on");
        row.updated_at = "2026-10-17T01:00:00.000Z";
      }

      const result = await reconcileContextMirror({ service: store, now: () => new Date("2026-10-17T01:20:00.000Z") });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(0);
      expect(result.committed).toBe(true);
      expect(await headMessage()).toContain("[skip ci]");
      const markerPath = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      expect(marker.conflicts.map((c: { key: string }) => c.key)).toContain("worker/first");
    });
  });

  it("records a durable last-run marker that survives across runs", async () => {
    const store = new FakeStore([{ key: "marked/row", type: "pattern", updated_at: "2026-08-15T09:30:00.000Z" }]);

    await reconcileContextMirror({ service: store });

    const state = JSON.parse(await readFile(stateFile, "utf8"));
    expect(state.lastUpdatedAt).toBe("2026-08-15T09:30:00.000Z");
    // Run time is per-machine health, not shared position: it lives in the
    // untracked heartbeat, not the tracked marker.
    expect(state.lastRunAt).toBeUndefined();
    const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8"));
    expect(Number.isNaN(Date.parse(heartbeat.lastRunAt))).toBe(false);
  });

  it("refuses to overwrite a mirror file carrying an uncommitted local edit, and says so", async () => {
    // ADR-005: "The reconciler must not silently clobber such an edit."
    const store = new FakeStore([
      { key: "worker/edited-entry", content: "Store version.", type: "pattern", updated_at: "2026-08-27T00:00:00.000Z" },
    ]);
    await reconcileContextMirror({ service: store });

    // A human edits the mirror file and does not commit it.
    const edited = "---\nname: pattern_edited_entry\ndescription: hand\nmetadata:\n  type: pattern\n---\n\nHand-written, uncommitted.\n";
    await writeFile(memoryFile("pattern_edited_entry.md"), edited);

    // The store's row moves on independently.
    store.rows[0].content = "Store moved on.";
    store.rows[0].updated_at = "2026-08-27T12:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conflicts).toEqual(["pattern_edited_entry.md"]);
    expect(result.written).toBe(0);
    expect(result.warning).toMatch(/NOT overwritten/);
    expect(result.warning).toMatch(/pattern_edited_entry\.md/);

    // The irreplaceable side survives; the store keeps its own version.
    expect(await readFile(memoryFile("pattern_edited_entry.md"), "utf8")).toBe(edited);
    expect(store.rows[0].content).toBe("Store moved on.");
  });

  it("protects an uncommitted edit on a page found by frontmatter name", async () => {
    // argus#431. The guard looked the edit up under the derived filename, so a
    // page resolved under its legacy filename was never protected.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(
      memoryFile("pattern_old_slug4.md"),
      "---\nname: pattern_legacy_key_four\ndescription: d\ntype: pattern\n---\n\nBody one.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy page"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);
    const edited = "---\nname: pattern_legacy_key_four\ndescription: d\ntype: pattern\n---\n\nHand-written, uncommitted.\n";
    await writeFile(memoryFile("pattern_old_slug4.md"), edited);

    const store = new FakeStore([{ key: "legacy-key-four", content: "Store moved on.", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conflicts).toEqual(["pattern_old_slug4.md"]);
    expect(await readFile(memoryFile("pattern_old_slug4.md"), "utf8")).toBe(edited);
  });

  it("refuses to overwrite a committed file whose body diverged from the row's recorded hash", async () => {
    // argus#379. locallyModifiedMirrorFiles only sees UNCOMMITTED edits, so a
    // file that was edited and committed — the common case in a vault whose
    // auto-commit hook runs constantly — had no protection at all.
    const store = new FakeStore([
      { key: "worker/diverged", content: "Store version.", type: "pattern" },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("Store version.");
    await reconcileContextMirror({ service: store });

    // The file gains content the store never received, and it is COMMITTED.
    const edited =
      "---\nname: pattern_diverged\ndescription: curated\ntype: pattern\n---\n\nStore version.\n\nA paragraph added in the vault and committed.\n";
    await writeFile(memoryFile("pattern_diverged.md"), edited);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "hand edit, committed"]);

    store.rows[0].content = "Store moved on.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Its own list, not `conflicts`: an uncommitted edit is usually in-flight
    // work, a diverged file is a deliberate change the store never received,
    // and the two are resolved differently.
    expect(result.diverged).toEqual(["pattern_diverged.md"]);
    expect(result.conflicts).toEqual([]);
    expect(result.written).toBe(0);
    expect(result.warning).toMatch(/diverged/);
    expect(await readFile(memoryFile("pattern_diverged.md"), "utf8")).toBe(edited);
  });

  it("writes normally when the file's body still matches the row's recorded hash", async () => {
    const store = new FakeStore([
      { key: "worker/in-step", content: "First body.", type: "pattern" },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("First body.");
    await reconcileContextMirror({ service: store });

    store.rows[0].content = "Second body.";
    store.rows[0].content_hash = await hashMemoryBody("First body.");
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conflicts).toEqual([]);
    expect(result.diverged).toEqual([]);
    expect(result.written).toBe(1);
    expect(await readFile(memoryFile("pattern_in_step.md"), "utf8")).toContain("Second body.");
  });

  it("writes to an existing page found by frontmatter name rather than creating a duplicate", async () => {
    // argus#380. Filenames are derived from the store key, and keys have
    // drifted: `example-page-any` derives example_legacy_page_any.md
    // while its mirror is on disk as example_legacy_page.md, carrying
    // `name: example-page-any` from an older naming rule. Deriving alone
    // would write a second, near-identical file.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(
      memoryFile("pattern_old_slug.md"),
      "---\nname: legacy-key-name\ndescription: curated\ntype: pattern\n---\n\nOriginal body.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy page"]);

    const store = new FakeStore([
      { key: "legacy-key-name", content: "Original body.", type: "pattern" },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("Original body.");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // No duplicate at the derived name.
    expect(await readIfPresent(memoryFile("pattern_legacy_key_name.md"))).toBeNull();
    const file = await readFile(memoryFile("pattern_old_slug.md"), "utf8");
    expect(file).toContain("Original body.");
    expect(file).toContain("description: curated");
  });

  it("updates a page found by frontmatter name under its real filename, not the derived one", async () => {
    // argus#431. The page is resolved by its frontmatter `name`, so the update
    // lands in the file it already lives in and no copy appears at the derived name.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(
      memoryFile("pattern_old_slug3.md"),
      "---\nname: pattern_legacy_key_three\ndescription: curated\ntype: pattern\n---\n\nBody one.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy page"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const store = new FakeStore([{ key: "legacy-key-three", content: "Body two.", type: "pattern" }]);
    store.rows[0].content_hash = await hashMemoryBody("Body one.");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readFile(memoryFile("pattern_old_slug3.md"), "utf8")).toContain("Body two.");
    expect(await readIfPresent(memoryFile("pattern_legacy_key_three.md"))).toBeNull();
  });

  it("updates a page another machine filed and pushed, instead of writing a second copy", async () => {
    // argus#431, the other half. Another machine files a page outside MEMORY/ and
    // pushes; the reconciler here then meets the same row. Before argus#441 it
    // resolved pages against the live vault, where Syncthing had delivered the
    // file untracked — invisible to `git grep` — so it wrote a duplicate into
    // MEMORY.
    const otherMachine = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-other-"));
    try {
      await git(otherMachine, ["clone", "-q", remoteDir, "."]);
      await git(otherMachine, ["config", "user.email", "test@example.com"]);
      await git(otherMachine, ["config", "user.name", "Test"]);
      await mkdir(path.join(otherMachine, "06.REFERENCE"), { recursive: true });
      const body = "---\nname: pattern_from_homelab\ndescription: hand-written\ntype: pattern\ntopics:\n  - homelab\n---\n\nFiled body.\n";
      await writeFile(path.join(otherMachine, "06.REFERENCE", "pattern_from_homelab.md"), body);
      await git(otherMachine, ["add", "-A"]);
      await git(otherMachine, ["commit", "-q", "-m", "memory: filed on homelab"]);
      await git(otherMachine, ["push", "-q", "origin", "main"]);
      // What Syncthing does: the bytes arrive here ahead of git.
      await mkdir(path.join(vaultDir, "06.REFERENCE"), { recursive: true });
      await writeFile(path.join(vaultDir, "06.REFERENCE", "pattern_from_homelab.md"), body);
    } finally {
      await rm(otherMachine, { recursive: true, force: true });
    }

    const store = new FakeStore([{ key: "from-homelab", content: "Filed body.", type: "pattern" }]);
    store.rows[0].content_hash = await hashMemoryBody("Filed body.");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readIfPresent(memoryFile("pattern_from_homelab.md"))).toBeNull();
    const filed = await readFile(path.join(vaultDir, "06.REFERENCE", "pattern_from_homelab.md"), "utf8");
    expect(filed).toContain("description: hand-written");
    expect(filed).toContain("topics:\n  - homelab\n");
  });

  it("keeps resolving to the same page on the next run, once name has been normalised", async () => {
    // The write sets `name` to the DERIVED name, so the legacy key no longer
    // matches. Resolution has to accept either, or the duplicate simply appears
    // one run later than it would have.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(
      memoryFile("pattern_old_slug2.md"),
      "---\nname: legacy-key-two\ndescription: d\ntype: pattern\n---\n\nBody one.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy page"]);

    const store = new FakeStore([{ key: "legacy-key-two", content: "Body one.", type: "pattern" }]);
    store.rows[0].content_hash = await hashMemoryBody("Body one.");
    await reconcileContextMirror({ service: store });

    store.rows[0].content = "Body two.";
    store.rows[0].content_hash = await hashMemoryBody("Body one.");
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readIfPresent(memoryFile("pattern_legacy_key_two.md"))).toBeNull();
    expect(await readFile(memoryFile("pattern_old_slug2.md"), "utf8")).toContain("Body two.");
  });

  it("creates the derived file when more than one page claims the name", async () => {
    // Ambiguity is not resolvable here, and picking one at random could write a
    // memory over an unrelated page. ADR-006 already refuses deletions for the
    // same reason; a write is safe to place at the derived name instead.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    for (const f of ["pattern_dup_a.md", "pattern_dup_b.md"]) {
      await writeFile(
        memoryFile(f),
        "---\nname: ambiguous-key\ndescription: d\ntype: pattern\n---\n\nBody.\n"
      );
    }
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "two pages, one name"]);

    const store = new FakeStore([{ key: "ambiguous-key", content: "New body.", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readFile(memoryFile("pattern_ambiguous_key.md"), "utf8")).toContain("New body.");
  });

  it("ignores a page whose name matches but whose type does not", async () => {
    // A reference page named like a feedback key is a different memory. Writing
    // the feedback row into it would silently merge two entries.
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(
      memoryFile("reference_wrong_type.md"),
      "---\nname: cross-type-key\ndescription: d\ntype: reference\n---\n\nReference body.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "reference page"]);

    const store = new FakeStore([{ key: "cross-type-key", content: "Feedback body.", type: "pattern" }]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readFile(memoryFile("reference_wrong_type.md"), "utf8")).toContain("Reference body.");
    expect(await readFile(memoryFile("pattern_cross_type_key.md"), "utf8")).toContain("Feedback body.");
  });

  it("writes a row whose file does not exist yet, hash or no hash", async () => {
    const store = new FakeStore([{ key: "worker/brand-new", content: "New.", type: "pattern" }]);
    store.rows[0].content_hash = "a-hash-matching-nothing-on-disk";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conflicts).toEqual([]);
    expect(result.diverged).toEqual([]);
    expect(result.written).toBe(1);
  });

  it("preserves a curated description when rewriting the file for a body change", async () => {
    // The store has no description column, so the mirror derives one from the
    // body's first line. Regenerating it on every write destroyed 466 curated
    // descriptions on the first real run — and description is what recall
    // relevance reads.
    const store = new FakeStore([
      { key: "worker/curated", content: "First body.", type: "pattern" },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("First body.");
    await reconcileContextMirror({ service: store });

    const curated =
      "---\nname: pattern_curated\ndescription: A hand-written summary that says what this is for.\ntype: pattern\n---\n\nFirst body.\n";
    await writeFile(memoryFile("pattern_curated.md"), curated);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "curate the description"]);

    store.rows[0].content = "Second body.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_curated.md"), "utf8");
    expect(file).toContain("description: A hand-written summary that says what this is for.");
    expect(file).toContain("Second body.");
  });

  it("keeps a quoted description verbatim when rewriting the file for a body change (argus#819)", async () => {
    const store = new FakeStore([{ key: "worker/quoted", content: "First body.", type: "pattern" }]);
    store.rows[0].content_hash = await hashMemoryBody("First body.");
    await reconcileContextMirror({ service: store });

    const quoted =
      "---\nname: pattern_quoted\ndescription: 'Rule: it''s curated'\ntype: pattern\n---\n\nFirst body.\n";
    await writeFile(memoryFile("pattern_quoted.md"), quoted);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "quote the description"]);

    store.rows[0].content = "Second body.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_quoted.md"), "utf8");
    expect(file).toContain("\ndescription: 'Rule: it''s curated'\ntype: pattern\n");
    expect(file).toContain("Second body.");
  });

  it("round-trips a body with markdown links, a source-session link included (argus#1128)", async () => {
    // context#426: the vault moves to file-relative markdown links. The store
    // keeps the body verbatim, so the file must carry it byte for byte and the
    // hash of what the file now says must be the row's.
    const body =
      "Decided in [the grilling session](../SESSIONS/2026-11-02-link-grilling.md#decision).\n\n" +
      "Related: [Verify first](pattern_verify_first.md) and [Old style](fact_old_style.md).";
    // Both links resolve: a link naming nothing is held out of the commit (memory-mcp#120), and this
    // test is about the bytes, not the links. The session page is a vault page the store does not hold.
    await mkdir(path.join(vaultDir, "SESSIONS"), { recursive: true });
    await writeFile(path.join(vaultDir, "SESSIONS", "2026-11-02-link-grilling.md"), "---\ntype: session\n---\n");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "session"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);
    const store = new FakeStore([
      { key: "worker/linked", content: body, type: "decision" },
      { key: "old-style", content: "Old style.", type: "fact" },
      { key: "verify-first", content: "Verify first.", type: "pattern" },
    ]);

    const first = await reconcileContextMirror({ service: store });

    expect(first.ok).toBe(true);
    const file = await readFile(memoryFile("decision_linked.md"), "utf8");
    expect(file.endsWith(`\n\n${body}\n`)).toBe(true);
    expect(await hashMemoryBody(readFrontmatter(file).body)).toBe(await hashMemoryBody(body));

    const second = await reconcileContextMirror({ service: store });
    expect(second.ok).toBe(true);
    expect(await readFile(memoryFile("decision_linked.md"), "utf8")).toBe(file);
  });

  it("carries forward frontmatter keys the mirror does not manage", async () => {
    // The mirror writes exactly name/description/type/applies_to. Everything
    // else a file carries was dropped on every rewrite — measured on the live
    // vault at 111 originSessionId, 57 modified, 42 tags, 42 timestamp and 38
    // title values, none of which exist anywhere else.
    const store = new FakeStore([
      { key: "worker/legacy", content: "First body.", type: "pattern" },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("First body.");
    await reconcileContextMirror({ service: store });

    const legacy =
      "---\nname: pattern_legacy\ndescription: curated\ntype: pattern\n" +
      "originSessionId: 00000000-0000-4000-8000-000000000000\n" +
      "title: A Legacy Title\n" +
      "tags: [feedback, typescript]\n" +
      "---\n\nFirst body.\n";
    await writeFile(memoryFile("pattern_legacy.md"), legacy);
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy frontmatter"]);

    store.rows[0].content = "Second body.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_legacy.md"), "utf8");
    expect(file).toContain("originSessionId: 00000000-0000-4000-8000-000000000000");
    expect(file).toContain("title: A Legacy Title");
    expect(file).toContain("tags: [feedback, typescript]");
    expect(file).toContain("description: curated");
    expect(file).toContain("Second body.");
  });

  it("carries forward a multi-line unmanaged key without mangling it", async () => {
    const store = new FakeStore([{ key: "worker/block", content: "First.", type: "pattern" }]);
    store.rows[0].content_hash = await hashMemoryBody("First.");
    await reconcileContextMirror({ service: store });

    await writeFile(
      memoryFile("pattern_block.md"),
      "---\nname: pattern_block\ndescription: d\ntype: pattern\n" +
        "aliases:\n  - one\n  - two\n---\n\nFirst.\n"
    );
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "block key"]);

    store.rows[0].content = "Second.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_block.md"), "utf8");
    expect(file).toContain("aliases:\n  - one\n  - two\n");
  });

  it("does not carry forward a key the mirror manages itself", async () => {
    // applies_to comes from the store's column. A stale value on disk must not
    // survive the store dropping it, or the field could never be cleared.
    const store = new FakeStore([
      { key: "worker/managed", content: "First.", type: "pattern", applies_to: ["wsl2"] },
    ]);
    store.rows[0].content_hash = await hashMemoryBody("First.");
    await reconcileContextMirror({ service: store });
    expect(await readFile(memoryFile("pattern_managed.md"), "utf8")).toContain("applies_to:");

    store.rows[0].applies_to = null;
    store.rows[0].content = "Second.";
    store.rows[0].updated_at = "2026-08-29T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readFile(memoryFile("pattern_managed.md"), "utf8")).not.toContain("applies_to");
  });

  it("derives a description for a file that has none to preserve", async () => {
    const store = new FakeStore([
      { key: "worker/underived", content: "The only line there is.", type: "pattern" },
    ]);

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const file = await readFile(memoryFile("pattern_underived.md"), "utf8");
    expect(file).toContain("description: The only line there is.");
  });

  it("still overwrites a mirror file that is merely stale, with no local edit", async () => {
    const store = new FakeStore([
      { key: "worker/clean-entry", content: "First.", type: "pattern", updated_at: "2026-08-27T00:00:00.000Z" },
    ]);
    await reconcileContextMirror({ service: store });

    store.rows[0].content = "Second.";
    store.rows[0].updated_at = "2026-08-27T12:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conflicts).toEqual([]);
    expect(result.written).toBe(1);
    expect(await readFile(memoryFile("pattern_clean_entry.md"), "utf8")).toContain("Second.");
  });

  it("reports the store read failing rather than throwing", async () => {
    const failing = {
      async getAllMemories(): Promise<Memory[]> {
        throw new Error("D1 unreachable");
      },
      async stampSourceIfUnchanged(): Promise<Memory | null> { return null; },
      async upsertMemory(): Promise<Memory> {
        throw new Error("unused");
      },
      async getTombstonedMemories(): Promise<TombstonedMemory[]> {
        throw new Error("unused");
      },
    };

    const result = await reconcileContextMirror({ service: failing });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("D1 unreachable");
  });

  // argus#465. memory_remember writes a new memory with `type → topics →
  // applies_to`. The store has no `topics` column, so a reconcile pass could
  // pick them up as carried unmanaged frontmatter and re-emit them after
  // `applies_to`: same content, different bytes, published to origin.
  it("re-mirrors a freshly written memory byte-identically, frontmatter key order included", async () => {
    await writeContextMirror({
      type: "fact",
      key: "sample-repo-git-sync",
      content: "The homelab repo syncs through git, not Syncthing.",
      topics: ["homelab"],
      appliesTo: ["homelab", "git"],
    });
    const written = memoryFile("fact_sample_repo_git_sync.md");
    const before = await readFile(written, "utf8");
    // Guard the premise: the fixture really carries every managed key in the
    // order memory_remember writes them.
    expect(before).toMatch(/\ntype: fact\ntopics:\n  - homelab\napplies_to:\n  - homelab\n  - git\n---\n/);
    const tipBefore = await revParse(remoteDir, "main");

    const store = new FakeStore();
    await store.upsertMemory("sample-repo-git-sync", "The homelab repo syncs through git, not Syncthing.", ["source:stdio"], "fact");
    store.rows[0].applies_to = ["homelab", "git"];
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(0);
    expect(await readFile(written, "utf8")).toBe(before);
    const { stdout } = await execFileAsync("git", ["diff", "--name-only", tipBefore, "main"], { cwd: remoteDir });
    expect(stdout.split("\n")).not.toContain("MEMORY/fact_sample_repo_git_sync.md");
  });

  it("writes a new page with the topics the store holds for it (#184)", async () => {
    const store = new FakeStore();
    await store.upsertMemory("topics-round-trip", "A fact the store filed under homelab.", ["source:stdio"], "fact");
    store.rows[0].topics = ["homelab"];
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const written = await readFile(memoryFile("fact_topics_round_trip.md"), "utf8");
    expect(written).toContain("topics:\n  - homelab\n");
  });

  it("restores a new page's description from the held commit that carried it (#184)", async () => {
    const held =
      "---\nname: fact_held_description_page\ndescription: The full description the gate held.\ntype: fact\ntopics:\n  - homelab\n---\n\nHeld body.\n";
    await mkdir(path.dirname(memoryFile("fact_held_description_page.md")), { recursive: true });
    await writeFile(memoryFile("fact_held_description_page.md"), held, "utf8");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "held page"]);
    await git(vaultDir, ["update-ref", "refs/memory-mcp/held/test-held-page", "HEAD"]);
    await git(vaultDir, ["reset", "-q", "--hard", "HEAD~1"]);

    const store = new FakeStore();
    await store.upsertMemory("held-description-page", "Held body.", ["source:stdio"], "fact");
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const written = await readFile(memoryFile("fact_held_description_page.md"), "utf8");
    expect(written).toContain("description: The full description the gate held.");
    expect(written).toContain("topics:\n  - homelab\n");
  });

  it("keeps a filed page's carried keys in place when re-mirroring it unchanged", async () => {
    // A page keeps its `topics`, and legacy keys sit after the managed block. None of it may move on a re-mirror.
    const original =
      "---\nname: pattern_filed_entry\ndescription: filed\ntype: pattern\ntopics:\n  - homelab\napplies_to:\n  - homelab\n" +
      "originSessionId: abc\ntags:\n  - one\n---\n\nFiled body.\n";
    await mkdir(path.dirname(memoryFile("pattern_filed_entry.md")), { recursive: true });
    await writeFile(memoryFile("pattern_filed_entry.md"), original, "utf8");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "filed"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const store = new FakeStore();
    await store.upsertMemory("pattern_filed_entry", "Filed body.", [], "pattern");
    store.rows[0].applies_to = ["homelab"];
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    expect(await readFile(memoryFile("pattern_filed_entry.md"), "utf8")).toBe(original);
  });

  it("leaves a page whose frontmatter differs only in key order untouched", async () => {
    // Semantically equal is equal: a page whose keys sit in another order is not
    // rewritten just to reorder them, so no publish can disagree with a replica.
    const original =
      "---\nname: pattern_legacy_order\ntype: pattern\ntopics:\n  - homelab\ntags:\n  - one\ndescription: legacy\n---\n\nLegacy body.\n";
    await mkdir(path.dirname(memoryFile("pattern_legacy_order.md")), { recursive: true });
    await writeFile(memoryFile("pattern_legacy_order.md"), original, "utf8");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "legacy page"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const store = new FakeStore();
    await store.upsertMemory("pattern_legacy_order", "Legacy body.", [], "pattern");
    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(0);
    expect(await readFile(memoryFile("pattern_legacy_order.md"), "utf8")).toBe(original);
  });

  // The issue's scenario end to end. Machine A remembers and publishes; machine
  // B's live vault receives the written page from Syncthing before git has
  // fetched it, so it sits there untracked. B's reconcile pass must not publish
  // different bytes for it, or B's fast-forward refuses over the local copy and
  // the next auto-commit forks main.
  it("lets the live vault fast-forward after a reconcile pass over freshly written memories", async () => {
    const machineA = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-machine-a-"));
    try {
      await git(machineA, ["clone", "-q", remoteDir, "."]);
      await git(machineA, ["config", "user.email", "a@example.com"]);
      await git(machineA, ["config", "user.name", "Machine A"]);
      process.env.CAIRN_VAULT_PATH = machineA;
      for (const [key, content] of [
        ["sample-repo-git-sync", "The homelab repo syncs through git."],
        ["shell-test-helper-extraction", "Extract bats helpers so shellcheck sees them."],
      ]) {
        const written = await writeContextMirror({ type: "pattern", key, content, topics: ["example-theme-eight"], appliesTo: ["shell"] });
        expect(written.ok).toBe(true);
      }

      // Syncthing: the written pages land in B's working tree, untracked.
      await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
      for (const name of ["pattern_sample_repo_git_sync.md", "pattern_shell_test_helper_extraction.md"]) {
        await writeFile(
          path.join(vaultDir, "MEMORY", name),
          await readFile(path.join(machineA, "MEMORY", name), "utf8"),
          "utf8"
        );
      }
      process.env.CAIRN_VAULT_PATH = vaultDir;

      const store = new FakeStore();
      await store.upsertMemory("sample-repo-git-sync", "The homelab repo syncs through git.", ["source:stdio"], "pattern");
      await store.upsertMemory("shell-test-helper-extraction", "Extract bats helpers so shellcheck sees them.", ["source:stdio"], "pattern");
      for (const row of store.rows) row.applies_to = ["shell"];
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.warning ?? "").not.toContain("live vault");
      expect(await revParse(vaultDir, "HEAD")).toBe(await revParse(remoteDir, "main"));
      const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
      expect(stdout).toBe("");
    } finally {
      await rm(machineA, { recursive: true, force: true });
    }
  });

  // argus#776. After #772 a run with nothing to do makes no commit, yet it
  // still logged the publish/reveal status — "published to origin/main, but the
  // live vault has diverged" — for a publish that never happened.
  describe("run log (argus#776)", () => {
    // The live vault and origin each gain a commit the other lacks.
    async function divergeLiveVault(): Promise<void> {
      const otherDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-other-"));
      try {
        await git(otherDir, ["clone", "-q", remoteDir, "."]);
        await git(otherDir, ["config", "user.email", "other@example.com"]);
        await git(otherDir, ["config", "user.name", "Other"]);
        await writeFile(path.join(otherDir, "theirs.md"), "theirs\n");
        await git(otherDir, ["add", "theirs.md"]);
        await git(otherDir, ["commit", "-q", "-m", "theirs"]);
        await git(otherDir, ["push", "-q", "origin", "main"]);
      } finally {
        await rm(otherDir, { recursive: true, force: true });
      }
      await writeFile(path.join(vaultDir, "ours.md"), "ours\n");
      await git(vaultDir, ["add", "ours.md"]);
      await git(vaultDir, ["commit", "-q", "-m", "ours"]);
    }

    it("prints no publish or reveal status for a run that made no commit", async () => {
      const store = new FakeStore([{ key: "stable/row", type: "pattern" }]);
      await reconcileContextMirror({ service: store });
      await divergeLiveVault();

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok && result.committed).toBe(false);
      const { stdout, stderr } = reconcileLogLines(result, "STAMP", "test backend");
      expect(stdout).toEqual(["[STAMP] memory-reconcile: 1 scanned, 0 written, 0 deleted, 0 stamped, no commit (test backend)"]);
      expect(stderr).toEqual([]);
    });

    it("keeps the publish and reveal status for a run that committed", async () => {
      const store = new FakeStore([{ key: "stable/row", type: "pattern" }]);
      await reconcileContextMirror({ service: store });
      await divergeLiveVault();
      store.add({ key: "worker/new", type: "pattern", updated_at: new Date().toISOString() });

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok && result.committed).toBe(true);
      const { stdout, stderr } = reconcileLogLines(result, "STAMP", "test backend");
      expect(stdout).toHaveLength(1);
      expect(stdout[0]).toMatch(/^\[STAMP\] memory-reconcile: .*1 written.*, committed \(test backend\)$/);
      expect(stderr).toEqual([
        "[STAMP] memory-reconcile: published to origin/main, but the live vault has diverged from it and was not updated",
      ]);
    });
  });

  // argus#484. A refused write used to be lost: the cursor advanced past the
  // row, nothing recorded the refusal, and the file was never looked at again.
  describe("refused writes (argus#484)", () => {
    // What a real store does on upsert: new body, its hash, a newer timestamp.
    async function storeUpdate(row: Memory, content: string, updatedAt: string): Promise<void> {
      row.content = content;
      row.content_hash = await hashMemoryBody(content);
      row.updated_at = updatedAt;
    }

    async function commitAll(message: string): Promise<void> {
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", message]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
    }

    async function markerConflicts(): Promise<{ key: string; reason: string; detail: string; seenAt: string }[]> {
      return JSON.parse(await readFile(stateFile, "utf8")).conflicts;
    }

    // A hand edit the store never received, committed, then a store update on
    // top: the one case where refusing is right.
    async function divergedFixture(): Promise<FakeStore> {
      const store = new FakeStore([
        { key: "worker/hand-edited", content: "Store version.", type: "pattern", updated_at: "2026-09-01T00:00:00.000Z" },
      ]);
      store.rows[0].content_hash = await hashMemoryBody("Store version.");
      await reconcileContextMirror({ service: store });

      await writeFile(
        memoryFile("pattern_hand_edited.md"),
        "---\nname: pattern_hand_edited\ndescription: d\ntype: pattern\n---\n\nStore version.\n\nAdded in the vault.\n"
      );
      await commitAll("hand edit");
      await storeUpdate(store.rows[0], "Store moved on.", "2026-09-02T00:00:00.000Z");
      return store;
    }

    it("overwrites a mirror that still holds an earlier store version — stale, not edited", async () => {
      // memory_remember updated the row, and its mirror
      // write failed, and the file kept the previous reconcile's body. The
      // store's hash is of the NEW body, so the old file never matches it —
      // every such file read as a hand edit and was refused.
      const store = new FakeStore([
        { key: "t3code-bind-host", content: "Set T3CODE_HOST=<tailnet-ip>.", type: "fact", updated_at: "2026-10-01T14:28:00.000Z" },
      ]);
      store.rows[0].content_hash = await hashMemoryBody("Set T3CODE_HOST=<tailnet-ip>.");
      await reconcileContextMirror({ service: store });

      await storeUpdate(store.rows[0], "Never set T3CODE_HOST on WSL2.", "2026-10-02T04:54:52.000Z");
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diverged).toEqual([]);
      expect(result.written).toBe(1);
      expect(await readFile(memoryFile("fact_t3code_bind_host.md"), "utf8")).toContain("Never set T3CODE_HOST on WSL2.");
      expect(await markerConflicts()).toEqual([]);
    });

    it("records a diverged write in the marker with an actionable reason", async () => {
      const store = await divergedFixture();

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diverged).toEqual(["pattern_hand_edited.md"]);
      const conflicts = await markerConflicts();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].key).toBe("worker/hand-edited");
      expect(conflicts[0].reason).toBe("diverged");
      // Which side differs, and how to settle it.
      expect(conflicts[0].detail).toContain("pattern_hand_edited.md");
      expect(conflicts[0].detail).toMatch(/memory_remember/);
      expect(result.refused.map((r) => r.key)).toEqual(["worker/hand-edited"]);

      // Surfaced outside the vault too, where a SessionStart signal can read it.
      const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8"));
      expect(heartbeat.refusals).toEqual([
        expect.objectContaining({ key: "worker/hand-edited", reason: "diverged" }),
      ]);
    });

    it("retries a refused row on the next pass even after the cursor has moved past it", async () => {
      const store = await divergedFixture();
      await reconcileContextMirror({ service: store });
      // A newer row moves the cursor beyond the refused one.
      store.add({ key: "worker/later", content: "Later.", type: "pattern", updated_at: "2026-09-05T00:00:00.000Z" });
      await reconcileContextMirror({ service: store });
      const state = JSON.parse(await readFile(stateFile, "utf8"));
      expect(state.lastUpdatedAt).toBe("2026-09-05T00:00:00.000Z");

      const commitsBefore = await commitCount(vaultDir);
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Still refused, still reported, every pass until resolved...
      expect(result.diverged).toEqual(["pattern_hand_edited.md"]);
      expect(result.warning).toMatch(/pattern_hand_edited\.md/);
      // ...but an unchanged refusal is not a change: no commit, no marker churn.
      expect(result.committed).toBe(false);
      expect(await commitCount(vaultDir)).toBe(commitsBefore);
      expect(await markerConflicts()).toHaveLength(1);
    });

    it("keeps the first-seen time of a refusal that persists", async () => {
      const store = await divergedFixture();
      await reconcileContextMirror({ service: store, now: () => new Date("2026-09-03T00:00:00.000Z") });
      await reconcileContextMirror({ service: store, now: () => new Date("2026-09-04T00:00:00.000Z") });

      expect((await markerConflicts())[0].seenAt).toBe("2026-09-03T00:00:00.000Z");
    });

    it("reconciles a refused row once resolved, and drops it from the retry set", async () => {
      // The marker in the vault, where production keeps it, so "the marker
      // change is committed" below is about the marker. With it outside, the
      // marker would not be in the vault at all.
      delete process.env.CAIRN_RECONCILE_STATE_FILE;
      stateFile = path.join(vaultDir, ".claude", "mcp-memory", "context-reconcile-state.json");
      const store = await divergedFixture();
      await reconcileContextMirror({ service: store });
      store.add({ key: "worker/later", content: "Later.", type: "pattern", updated_at: "2026-09-05T00:00:00.000Z" });
      await reconcileContextMirror({ service: store });

      // Resolved in the vault: the owner takes the store's side. The row's
      // timestamp does not move, so only the retry set can bring it back.
      await writeFile(
        memoryFile("pattern_hand_edited.md"),
        "---\nname: pattern_hand_edited\ndescription: d\ntype: pattern\n---\n\nStore moved on.\n"
      );
      await commitAll("resolve: take the store's version");

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diverged).toEqual([]);
      expect(result.refused).toEqual([]);
      expect(await markerConflicts()).toEqual([]);
      // The marker change is committed, so the vault stays clean.
      expect(result.committed).toBe(true);
      const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: vaultDir });
      expect(stdout).toBe("");
      const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8"));
      expect(heartbeat.refusals).toEqual([]);

      // Idempotent afterwards: nothing to write, nothing to commit.
      const again = await reconcileContextMirror({ service: store });
      expect(again.ok && again.committed).toBe(false);
      expect(again.ok && again.written).toBe(0);
    });

    it("clears a refusal resolved by re-saving the file's version to the store", async () => {
      const store = await divergedFixture();
      await reconcileContextMirror({ service: store });

      // The file wins: its body goes back to the store, as memory_remember would.
      await storeUpdate(store.rows[0], "Store version.\n\nAdded in the vault.", "2026-09-06T00:00:00.000Z");
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diverged).toEqual([]);
      expect(await markerConflicts()).toEqual([]);
      expect(await readFile(memoryFile("pattern_hand_edited.md"), "utf8")).toContain("Added in the vault.");
    });

    it("records and retries a write refused for an uncommitted local edit", async () => {
      const store = new FakeStore([
        { key: "worker/sample", content: "Store version.", type: "pattern", updated_at: "2026-09-01T00:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store });
      const original = await readFile(memoryFile("pattern_sample.md"), "utf8");
      await writeFile(memoryFile("pattern_sample.md"), original.replace("Store version.", "Uncommitted."));
      await storeUpdate(store.rows[0], "Store moved on.", "2026-09-02T00:00:00.000Z");

      const refused = await reconcileContextMirror({ service: store });
      expect(refused.ok && refused.conflicts).toEqual(["pattern_sample.md"]);
      expect((await markerConflicts()).map((c) => [c.key, c.reason])).toEqual([["worker/sample", "uncommitted"]]);

      // The edit is discarded; the next pass applies the store's version.
      await git(vaultDir, ["checkout", "--", "MEMORY/pattern_sample.md"]);
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.conflicts).toEqual([]);
      expect(result.written).toBe(1);
      expect(await readFile(memoryFile("pattern_sample.md"), "utf8")).toContain("Store moved on.");
      expect(await markerConflicts()).toEqual([]);
    });

    it("re-examines every row once when the marker predates the retry set", async () => {
      // Refusals before argus#484 were never recorded, so the retry set cannot
      // bring them back. The first run on a marker without `mirroredBodyHashes`
      // scans every row, exactly as a missing marker already does.
      const store = await divergedFixture();
      store.add({ key: "worker/later", content: "Later.", type: "pattern", updated_at: "2026-09-05T00:00:00.000Z" });
      const legacy = JSON.parse(await readFile(stateFile, "utf8"));
      delete legacy.mirroredBodyHashes;
      legacy.lastUpdatedAt = "2026-09-05T00:00:00.000Z";
      await writeFile(stateFile, JSON.stringify(legacy, null, 2));

      const first = await reconcileContextMirror({ service: store });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.scanned).toBe(2);
      expect(first.diverged).toEqual(["pattern_hand_edited.md"]);
      expect((await markerConflicts()).map((c) => c.key)).toEqual(["worker/hand-edited"]);

      // Once only: the next run is back to the cursor plus the retry set.
      store.add({ key: "worker/untouched", content: "Old.", type: "pattern", updated_at: "2026-08-01T00:00:00.000Z" });
      const second = await reconcileContextMirror({ service: store });
      expect(second.ok && second.scanned).toBe(2);
    });

    it("drops a write refusal once the row is forgotten and its tombstone handled", async () => {
      const store = await divergedFixture();
      await reconcileContextMirror({ service: store });

      await store.forget("worker/hand-edited");
      await reconcileContextMirror({ service: store });

      // The diverged file does not hash to the tombstone, so the delete is
      // refused instead — one entry for the key, the deletion's.
      const conflicts = await markerConflicts();
      expect(conflicts.map((c) => [c.key, c.reason])).toEqual([["worker/hand-edited", "hash-mismatch"]]);
    });

    // argus#559: the same false positive, on the deletion side. The tombstone's
    // hash is of the FINAL body, so a forget arriving before that body was ever
    // mirrored met the earlier file and refused it as a hand edit.
    it("deletes a mirror that still holds an earlier store version when the row is forgotten", async () => {
      const store = new FakeStore([
        { key: "worker/stale", content: "First version.", type: "pattern", updated_at: "2026-09-01T00:00:00.000Z" },
      ]);
      store.rows[0].content_hash = await hashMemoryBody("First version.");
      await reconcileContextMirror({ service: store });

      // Updated, then forgotten, with no reconcile between: the second body
      // never reached the file.
      await storeUpdate(store.rows[0], "Second version.", "2026-09-02T00:00:00.000Z");
      await store.forget("worker/stale");
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused).toEqual([]);
      expect(result.deleted).toBe(1);
      expect(await readIfPresent(memoryFile("pattern_stale.md"))).toBeNull();
      expect(await markerConflicts()).toEqual([]);
    });

    it("still refuses to delete a hand-edited mirror of an earlier store version", async () => {
      const store = new FakeStore([
        { key: "worker/stale-edited", content: "First version.", type: "pattern", updated_at: "2026-09-01T00:00:00.000Z" },
      ]);
      store.rows[0].content_hash = await hashMemoryBody("First version.");
      await reconcileContextMirror({ service: store });

      // Matches neither the tombstone's body nor the one last mirrored here.
      await writeFile(
        memoryFile("pattern_stale_edited.md"),
        "---\nname: pattern_stale_edited\ndescription: d\ntype: pattern\n---\n\nFirst version.\n\nAdded in the vault.\n"
      );
      await commitAll("hand edit");
      await storeUpdate(store.rows[0], "Second version.", "2026-09-02T00:00:00.000Z");
      await store.forget("worker/stale-edited");
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(result.refused.map((c) => [c.key, c.reason])).toEqual([["worker/stale-edited", "hash-mismatch"]]);
      expect(await readIfPresent(memoryFile("pattern_stale_edited.md"))).not.toBeNull();
    });
  });

  // argus#762. A memory_forget on an untyped row tombstones it with no type, so
  // the reconciler could not derive `<type>_<slug>` and skipped it — leaving a
  // page whose only row was that row on disk with no sanctioned way to remove
  // it. ADR-006 amendment: such a tombstone matches a page by `name == key`
  // only, the page's own type must be a memory type, and the hash gate falls
  // back to the hash of the content the store holds.
  describe("untyped tombstones (argus#762)", () => {
    const orphanBody = "Store moved on.";
    const hoursAgo = (n: number): string => new Date(Date.now() - n * 3_600_000).toISOString();

    async function commitAt(message: string, when: string): Promise<void> {
      await git(vaultDir, ["add", "-A"]);
      await execFileAsync("git", ["commit", "-q", "-m", message], {
        cwd: vaultDir,
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      });
      await git(vaultDir, ["push", "-q", "origin", "main"]);
    }

    // A page the files→store sync keyed by its `name`, committed well before
    // anything forgot it.
    async function orphanPage(opts: { name?: string; type?: string; body?: string; file?: string } = {}): Promise<string> {
      const { name = "pattern_sample", type = "pattern", body = orphanBody, file = `${name}.md` } = opts;
      const page = memoryFile(file);
      await mkdir(path.dirname(page), { recursive: true });
      await writeFile(page, `---\nname: ${name}\ndescription: d\ntype: ${type}\n---\n\n${body}\n`);
      await writeFile(memoryFile("pattern_kept.md"), `---\nname: pattern_kept\ndescription: k\ntype: pattern\n---\n\nKept.\n`);
      await commitAt(`orphan page ${file}`, hoursAgo(48));
      return page;
    }

    // What the live rows look like: no type, no recorded hash, content kept.
    function untypedTombstone(store: FakeStore, key = "pattern_sample", content: string | null = orphanBody): void {
      store.tombstones.push({ key, type: null, deleted_at: hoursAgo(1), content, content_hash: null });
    }

    it("deletes the page named by the key, leaving its neighbours, when the body hashes to the stored content", async () => {
      const page = await orphanPage();
      const store = new FakeStore();
      untypedTombstone(store);

      const before = await commitCount(vaultDir);
      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused).toEqual([]);
      expect(result.deleted).toBe(1);
      expect(result.committed).toBe(true);
      expect(await readIfPresent(page)).toBeNull();
      expect(await readIfPresent(memoryFile("pattern_kept.md"))).not.toBeNull();
      expect(await commitCount(vaultDir)).toBe(before + 1);
    });

    it("uses the recorded hash when the row has one", async () => {
      const page = await orphanPage();
      const store = new FakeStore();
      store.tombstones.push({
        key: "pattern_sample",
        type: null,
        deleted_at: hoursAgo(1),
        content: null,
        content_hash: await hashMemoryBody(orphanBody),
      });

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(1);
      expect(await readIfPresent(page)).toBeNull();
    });

    it("refuses when the page body no longer hashes to the stored content", async () => {
      const page = await orphanPage({ body: "Edited in the vault." });
      const store = new FakeStore();
      untypedTombstone(store);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(result.refused.map((c) => [c.key, c.reason])).toEqual([["pattern_sample", "hash-mismatch"]]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("refuses when the row has neither a hash nor content", async () => {
      const page = await orphanPage();
      const store = new FakeStore();
      untypedTombstone(store, "pattern_sample", null);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused.map((c) => c.reason)).toEqual(["hash-mismatch"]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("refuses a page whose own type is not a memory type", async () => {
      const page = await orphanPage({ type: "note" });
      const store = new FakeStore();
      untypedTombstone(store);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(result.refused.map((c) => [c.key, c.reason])).toEqual([["pattern_sample", "not-a-memory"]]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("settles, recording no refusal, when a live typed row derives the same name", async () => {
      const page = await orphanPage();
      // `dirty` typed `pattern` mirrors to pattern_sample.md: the page is a live
      // memory's, whatever the tombstone says. Nothing is deleted, and since
      // nothing is left for a person to decide, nothing is held as a refusal.
      const store = new FakeStore([
        { key: "sample", content: orphanBody, type: "pattern", content_hash: await hashMemoryBody(orphanBody) },
      ]);
      await reconcileContextMirror({ service: store });
      untypedTombstone(store);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(result.refused).toEqual([]);
      expect(result.outstanding).toEqual([]);
      expect(result.warning).toContain("pattern_sample");
      expect(result.warning).toContain('"sample"');
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("still refuses a name claim it cannot rule out when the store listing may be truncated", async () => {
      const page = await orphanPage();
      // The listing stops at one row, so the row that would claim the name is
      // out of sight: no live memory can be ruled out.
      const store = new FakeStore([
        { key: "other", content: "Other.", type: "pattern" },
        { key: "sample", content: orphanBody, type: "pattern", content_hash: await hashMemoryBody(orphanBody) },
      ]);
      untypedTombstone(store);

      const result = await reconcileContextMirror({ service: store, storeLimit: 1 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(result.refused.map((c) => [c.key, c.reason])).toEqual([["pattern_sample", "name-claimed"]]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    // argus#879. A refusal is carried in the marker for as long as nothing
    // settles it, and a tombstone behind the deletion cursor was never looked at
    // again — so refusals recorded by an earlier build stood forever, long after
    // the condition behind them had gone.
    describe("carried deletion refusals (argus#879)", () => {
      const firstSeen = "2026-10-19T20:46:48.899Z";

      // A marker as an earlier build left it: the cursor already past the
      // tombstone, the refusal carried.
      async function carryRefusal(key: string, reason: string): Promise<void> {
        await writeFile(
          stateFile,
          JSON.stringify({
            lastUpdatedAt: hoursAgo(0.5),
            lastDeletedAt: hoursAgo(0.5),
            reconciledKeys: [],
            conflicts: [{ key, reason, detail: "carried from an earlier run", seenAt: firstSeen }],
            mirroredBodyHashes: {},
            untypedTombstonesRescanned: true,
          })
        );
      }

      async function markerConflicts(): Promise<unknown[]> {
        return (JSON.parse(await readFile(stateFile, "utf8")) as { conflicts: unknown[] }).conflicts;
      }

      async function heartbeatRefusals(): Promise<unknown[]> {
        return (JSON.parse(await readFile(heartbeatFile, "utf8")) as { refusals: unknown[] }).refusals;
      }

      it("drops a carried name-claimed refusal while a live row still claims the name", async () => {
        const page = await orphanPage();
        const store = new FakeStore([
          { key: "sample", content: orphanBody, type: "pattern", content_hash: await hashMemoryBody(orphanBody) },
        ]);
        store.tombstones.push({ key: "pattern_sample", type: null, deleted_at: hoursAgo(5), content: orphanBody, content_hash: null });
        await carryRefusal("pattern_sample", "name-claimed");

        const result = await reconcileContextMirror({ service: store });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.deleted).toBe(0);
        expect(result.outstanding).toEqual([]);
        expect(await markerConflicts()).toEqual([]);
        expect(await heartbeatRefusals()).toEqual([]);
        expect(await readIfPresent(page)).not.toBeNull();
      });

      it("drops a carried refusal whose tombstone is no longer in the store", async () => {
        await carryRefusal("project-sample-server", "hash-mismatch");
        const store = new FakeStore();

        const result = await reconcileContextMirror({ service: store });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.outstanding).toEqual([]);
        expect(await markerConflicts()).toEqual([]);
        expect(await heartbeatRefusals()).toEqual([]);
      });

      it("re-judges a carried refusal, settling it once the page it named is gone", async () => {
        await carryRefusal("project-sample-server", "hash-mismatch");
        const store = new FakeStore();
        store.tombstones.push({
          key: "project-sample-server",
          type: "fact",
          deleted_at: hoursAgo(5),
          content: "Old body.",
          content_hash: await hashMemoryBody("Old body."),
        });

        const result = await reconcileContextMirror({ service: store });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.outstanding).toEqual([]);
        expect(await markerConflicts()).toEqual([]);
      });

      it("keeps a carried refusal, and the time it was first seen, while its page still differs", async () => {
        const page = await orphanPage({ body: "Edited in the vault." });
        const store = new FakeStore();
        store.tombstones.push({ key: "pattern_sample", type: null, deleted_at: hoursAgo(5), content: orphanBody, content_hash: null });
        await carryRefusal("pattern_sample", "hash-mismatch");

        const result = await reconcileContextMirror({ service: store });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.deleted).toBe(0);
        expect(result.outstanding.map((c) => [c.key, c.reason, c.seenAt])).toEqual([
          ["pattern_sample", "hash-mismatch", firstSeen],
        ]);
        expect(await readIfPresent(page)).not.toBeNull();
      });

      it("does not touch a carried write refusal, which the retry set owns", async () => {
        await carryRefusal("pattern_unrelated", "diverged");
        const store = new FakeStore();

        const result = await reconcileContextMirror({ service: store });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.outstanding.map((c) => c.key)).toEqual(["pattern_unrelated"]);
      });
    });

    it("refuses when more than one page is named by the key", async () => {
      const page = await orphanPage();
      await writeFile(path.join(vaultDir, "pattern_sample_copy.md"), await readFile(page, "utf8"));
      await commitAt("a second page claiming the name", hoursAgo(47));
      const store = new FakeStore();
      untypedTombstone(store);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused.map((c) => c.reason)).toEqual(["ambiguous"]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("matches by key only: no derived name and no slug fallback", async () => {
      // `worker/dirty` would slug to `dirty`; a typed row would derive
      // pattern_sample. An untyped tombstone names no page here.
      const page = await orphanPage();
      const store = new FakeStore();
      untypedTombstone(store, "worker/sample");

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused).toEqual([]);
      expect(result.deleted).toBe(0);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("treats a key no page is named by as satisfied, silently", async () => {
      const store = new FakeStore();
      untypedTombstone(store, "project/never-mirrored");

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused).toEqual([]);
      expect(result.deleted).toBe(0);
    });

    it("keeps the touched-after-tombstone guard (argus#720)", async () => {
      const page = await orphanPage();
      const store = new FakeStore();
      untypedTombstone(store);
      await writeFile(page, (await readFile(page, "utf8")).replace("description: d", "description: refiled"));
      await commitAt("touched after the forget", new Date().toISOString());

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refused.map((c) => c.reason)).toEqual(["touched-after-tombstone"]);
      expect(await readIfPresent(page)).not.toBeNull();
    });

    it("re-examines untyped tombstones behind the cursor once, for a marker that predates them", async () => {
      // The live tombstones were written before this build, and the marker's
      // deletion cursor has since moved past them. Without one look back they
      // would never be examined.
      const page = await orphanPage();
      const store = new FakeStore();
      untypedTombstone(store);
      const cursor = new Date(Date.now() - 60_000).toISOString();
      await writeFile(
        stateFile,
        JSON.stringify({
          lastUpdatedAt: cursor,
          lastDeletedAt: cursor,
          reconciledKeys: [],
          conflicts: [],
          mirroredBodyHashes: {},
        })
      );

      const first = await reconcileContextMirror({ service: store });

      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.deleted).toBe(1);
      expect(await readIfPresent(page)).toBeNull();
      expect(JSON.parse(await readFile(stateFile, "utf8")).untypedTombstonesRescanned).toBe(true);

      store.tombstoneQueries = [];
      await reconcileContextMirror({ service: store });
      expect(store.tombstoneQueries).not.toContain(null);
    });

    it("still skips typed tombstones behind the cursor on that one look back", async () => {
      // Only untyped tombstones were never examined. A typed one behind the
      // cursor was settled or refused already and must not be re-judged.
      const typed = await orphanPage({ name: "pattern_typed_old", file: "pattern_typed_old.md" });
      const store = new FakeStore();
      store.tombstones.push({
        key: "typed-old",
        type: "pattern",
        deleted_at: hoursAgo(1),
        content: orphanBody,
        content_hash: await hashMemoryBody(orphanBody),
      });
      const cursor = new Date(Date.now() - 60_000).toISOString();
      await writeFile(
        stateFile,
        JSON.stringify({ lastUpdatedAt: cursor, lastDeletedAt: cursor, reconciledKeys: [], conflicts: [], mirroredBodyHashes: {} })
      );

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(0);
      expect(await readIfPresent(typed)).not.toBeNull();
    });
  });

  // memory-mcp#120: one page with a link that names nothing must not hold every page in its
  // commit at the vault's gate. The vault in these tests has no check.sh, so the gate passes
  // everything: what is asserted is what the reconciler stages and records.
  describe("dangling links (memory-mcp#120)", () => {
    async function heartbeatRefusals(): Promise<{ key: string; reason: string; detail: string }[]> {
      return JSON.parse(await readFile(heartbeatFile, "utf8")).refusals;
    }

    it("writes the pages that resolve and holds out the one whose link names nothing", async () => {
      const store = new FakeStore([
        { key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/bad", content: "Intro.\nSee [Ghost page](pattern_ghost.md) for more.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/links-good", content: "Relates to [Good](pattern_good.md).", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(2);
      expect(result.committed).toBe(true);
      expect(await readIfPresent(memoryFile("pattern_good.md"))).not.toBeNull();
      expect(await readIfPresent(memoryFile("pattern_links_good.md"))).not.toBeNull();
      expect(await readIfPresent(memoryFile("pattern_bad.md"))).toBeNull();
    });

    it("records the held page in the heartbeat with its line and the link that names nothing", async () => {
      const store = new FakeStore([
        { key: "worker/bad", content: "Intro.\nSee [Ghost page](pattern_ghost.md) for more.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      await reconcileContextMirror({ service: store });

      const refusals = await heartbeatRefusals();
      expect(refusals).toHaveLength(1);
      expect(refusals[0].key).toBe("worker/bad");
      expect(refusals[0].reason).toBe("dangling-link");
      expect(refusals[0].detail).toContain("pattern_bad.md body line 2");
      expect(refusals[0].detail).toContain("[Ghost page](pattern_ghost.md)");
    });

    it("retries the held page every run and writes it once its link resolves", async () => {
      const store = new FakeStore([
        { key: "worker/bad", content: "See [Ghost page](pattern_ghost.md).", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store });

      const secondRun = await reconcileContextMirror({ service: store });
      expect(secondRun.ok).toBe(true);
      expect(await heartbeatRefusals()).toHaveLength(1);
      expect(await readIfPresent(memoryFile("pattern_bad.md"))).toBeNull();

      store.rows[0].content = "See [Good](pattern_good.md).";
      store.rows[0].updated_at = "2026-12-04T02:00:00.000Z";
      store.add({ key: "worker/good", content: "Target.", type: "pattern", updated_at: "2026-12-04T02:00:00.000Z" });
      const thirdRun = await reconcileContextMirror({ service: store });

      expect(thirdRun.ok).toBe(true);
      expect(await readIfPresent(memoryFile("pattern_bad.md"))).not.toBeNull();
      expect(await heartbeatRefusals()).toEqual([]);
    });

    it("holds out a page that carries an old wikilink and writes the markdown pages beside it", async () => {
      const store = new FakeStore([
        { key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/old-form", content: "Intro.\nSee [[ghost_page]] for more.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(1);
      expect(await readIfPresent(memoryFile("pattern_old_form.md"))).toBeNull();
      const refusals = await heartbeatRefusals();
      expect(refusals).toHaveLength(1);
      expect(refusals[0].key).toBe("worker/old-form");
      expect(refusals[0].reason).toBe("wikilink");
      expect(refusals[0].detail).toContain("pattern_old_form.md body line 2");
      expect(refusals[0].detail).toContain("[[ghost_page]]");
    });

    it("holds out a page whose markdown link names a file that does not exist", async () => {
      const store = new FakeStore([
        { key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        {
          key: "worker/md-bad",
          content: "Intro.\nRelated: [Gone page](pattern_ghost.md) and [Good](pattern_good.md) and [web](https://example.com/x.md).",
          type: "pattern",
          updated_at: "2026-12-04T01:00:00.000Z",
        },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(await readIfPresent(memoryFile("pattern_md_bad.md"))).toBeNull();
      expect(await readIfPresent(memoryFile("pattern_good.md"))).not.toBeNull();
      const refusals = await heartbeatRefusals();
      expect(refusals).toHaveLength(1);
      expect(refusals[0].key).toBe("worker/md-bad");
      expect(refusals[0].reason).toBe("dangling-link");
      expect(refusals[0].detail).toContain("pattern_md_bad.md body line 2");
      expect(refusals[0].detail).toContain("[Gone page](pattern_ghost.md)");
    });

    it("holds only the page linking a live row whose page was deleted from the vault (memory-mcp#183)", async () => {
      const store = new FakeStore([
        { key: "worker/gone", content: "Target.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        // Moves the cursor past worker/gone, so the next run does not write its page again.
        { key: "worker/newer", content: "Other.", type: "pattern", updated_at: "2026-12-04T01:30:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store });
      await git(vaultDir, ["pull", "-q", "origin", "main"]);
      await git(vaultDir, ["rm", "-q", path.relative(vaultDir, memoryFile("pattern_gone.md"))]);
      await git(vaultDir, ["commit", "-q", "-m", "consolidation"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      store.add({ key: "worker/linker", content: "See [Gone](pattern_gone.md).", type: "pattern", updated_at: "2026-12-04T02:00:00.000Z" });
      store.add({ key: "worker/chained", content: "See [Linker](pattern_linker.md).", type: "pattern", updated_at: "2026-12-04T02:00:00.000Z" });
      store.add({ key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T02:00:00.000Z" });

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      expect(await readIfPresent(memoryFile("pattern_good.md"))).not.toBeNull();
      expect(await readIfPresent(memoryFile("pattern_linker.md"))).toBeNull();
      expect(await readIfPresent(memoryFile("pattern_chained.md"))).toBeNull();
      expect((await heartbeatRefusals()).map((r) => r.key).sort()).toEqual(["worker/chained", "worker/linker"]);
    });

    it("accepts a link to a hand-written vault page the store does not hold", async () => {
      await mkdir(path.join(vaultDir, "TOPICS"), { recursive: true });
      await writeFile(path.join(vaultDir, "TOPICS", "example-theme-one.md"), "---\ntype: topic\n---\n");
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "topic"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      const store = new FakeStore([
        { key: "worker/hub-link", content: "Read [Working style](../TOPICS/example-theme-one.md).", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(1);
      expect(await heartbeatRefusals()).toEqual([]);
    });

    it("holds out a page linking a file that only exists in ARCHIVE/ or a different folder (memory-mcp#218)", async () => {
      await mkdir(path.join(vaultDir, "ARCHIVE", "memory"), { recursive: true });
      await writeFile(
        path.join(vaultDir, "ARCHIVE", "memory", "fact_archived.md"),
        "---\nname: fact_archived\ntype: fact\nsuperseded_by: fact_other\n---\nold\n"
      );
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "archive"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      const store = new FakeStore([
        { key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/links-archive", content: "See [Archived](fact_archived.md).", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
        { key: "worker/wrong-folder", content: "See [Good](../SOURCES/pattern_good.md).", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.written).toBe(1);
      expect(await readIfPresent(memoryFile("pattern_good.md"))).not.toBeNull();
      expect(await readIfPresent(memoryFile("pattern_links_archive.md"))).toBeNull();
      expect(await readIfPresent(memoryFile("pattern_wrong_folder.md"))).toBeNull();
      expect((await heartbeatRefusals()).map((r) => r.key).sort()).toEqual([
        "worker/links-archive",
        "worker/wrong-folder",
      ]);
    });

    it("holds out a page linking another page deleted by a tombstone in the same batch (memory-mcp#218)", async () => {
      const store = new FakeStore([
        { key: "worker/doomed", content: "Soon gone.", type: "pattern", updated_at: "2026-12-04T01:00:00.000Z" },
      ]);
      await reconcileContextMirror({ service: store });
      const doomed = store.rows[0];
      store.rows.length = 0;
      store.tombstones.push({
        key: doomed.key,
        type: doomed.type,
        content: doomed.content,
        content_hash: await hashMemoryBody(doomed.content),
        // After the test commit's wall-clock timestamp so the touched-after-tombstone guard accepts it.
        deleted_at: new Date(Date.now() + 60_000).toISOString(),
      });
      store.add({ key: "worker/good", content: "Plain body.", type: "pattern", updated_at: "2026-12-04T02:00:00.000Z" });
      store.add({
        key: "worker/links-doomed",
        content: "See [Doomed](pattern_doomed.md).",
        type: "pattern",
        updated_at: "2026-12-04T02:00:00.000Z",
      });

      const result = await reconcileContextMirror({ service: store });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deleted).toBe(1);
      expect(result.written).toBe(1);
      expect(await readIfPresent(memoryFile("pattern_doomed.md"))).toBeNull();
      expect(await readIfPresent(memoryFile("pattern_good.md"))).not.toBeNull();
      expect(await readIfPresent(memoryFile("pattern_links_doomed.md"))).toBeNull();
      expect((await heartbeatRefusals()).map((r) => r.key)).toEqual(["worker/links-doomed"]);
    });
  });
});
