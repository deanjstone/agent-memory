// memory-mcp#119: the reconciler swaps pending GitHub issue/PR URLs for
// ../ISSUES/ pages and unmirrored session ids for ../SESSIONS/ pages once they
// are mirrored in the vault, and stageMirrorWrite trims optional related links
// rather than letting links push a fitting memory over the 5 KB cap.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import { stageMirrorWrite } from "../../src/services/contextMirror.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import type { Memory, MemoryLifecycle, MemoryType, TombstonedMemory } from "../../src/types.js";

const execFileAsync = promisify(execFile);
const CAP = 5120;

let vaultDir: string;
let remoteDir: string;
let stateDir: string;
const saved: Record<string, string | undefined> = {};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

async function seedVault(files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
    await writeFile(path.join(vaultDir, rel), body);
  }
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "seed"]);
  await git(vaultDir, ["push", "-q", "origin", "main"]);
}

class FakeStore {
  rows: Memory[] = [];
  async getTombstonedMemories(): Promise<TombstonedMemory[]> {
    return [];
  }
  async getAllMemories(limit = 1000): Promise<Memory[]> {
    return this.rows.slice(0, limit);
  }
  async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null> {
    const row = this.rows.find((m) => m.key === key && m.updated_at === expectedUpdatedAt);
    if (!row) return null;
    row.tags = tags;
    return row;
  }
  async upsertMemory(
    key: string,
    content: string,
    tags: string[],
    type?: MemoryType,
    appliesTo?: string[],
    topics?: string[],
    lifecycle?: MemoryLifecycle
  ): Promise<Memory> {
    const existing = this.rows.find((m) => m.key === key);
    const updated: Memory = {
      id: existing?.id ?? `id-${key}`,
      key,
      content,
      tags,
      type: type ?? existing?.type ?? null,
      created_at: existing?.created_at ?? "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-08T01:00:00.000Z",
      content_hash: await hashMemoryBody(content),
      applies_to: appliesTo ?? existing?.applies_to ?? null,
      topics: topics ?? existing?.topics ?? null,
      status: lifecycle?.status ?? existing?.status ?? null,
      stale_after: lifecycle?.stale_after ?? existing?.stale_after ?? null,
      superseded_by: lifecycle?.superseded_by ?? existing?.superseded_by ?? null,
      superseded_at: lifecycle?.superseded_at ?? existing?.superseded_at ?? null,
    };
    const idx = this.rows.findIndex((m) => m.key === key);
    if (idx >= 0) this.rows[idx] = updated;
    else this.rows.push(updated);
    return updated;
  }
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-links-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-links-remote-"));
  stateDir = await mkdtemp(path.join(tmpdir(), "mcp-reconcile-links-state-"));
  await git(remoteDir, ["init", "--bare", "-q"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  for (const key of ["CAIRN_VAULT_PATH", "CAIRN_RECONCILE_STATE_FILE", "CAIRN_RECONCILE_HEARTBEAT_FILE"]) {
    saved[key] = process.env[key];
  }
  process.env.CAIRN_VAULT_PATH = vaultDir;
  process.env.CAIRN_RECONCILE_STATE_FILE = path.join(stateDir, "state.json");
  process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = path.join(stateDir, "heartbeat.json");
  await seedVault({
    "MEMORY.md": "# Memory Index\n",
    "MEMORY/.gitkeep": "",
    "scripts/generate_topic_hubs.py": "#!/usr/bin/env python3\n",
  });
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(vaultDir, { recursive: true, force: true });
  await rm(remoteDir, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

describe("reconciler swaps pending URL and session links once mirrored (memory-mcp#119)", () => {
  it("keeps GitHub URL while open, then swaps it and the session id once mirrored in ISSUES/ and SESSIONS/", async () => {
    const initialBody = [
      "Important decision.",
      "",
      "## Links",
      "",
      "- Related: none",
      "- Session: `sess-abc` (unmirrored)",
      "- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)",
    ].join("\n");

    const store = new FakeStore();
    store.rows.push({
      id: "id-1",
      key: "decision/links",
      content: initialBody,
      tags: ["source:remote-mcp"],
      type: "decision",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
      content_hash: await hashMemoryBody(initialBody),
      applies_to: null,
      topics: null,
    });

    // First run: issue still open, session not yet mirrored -> URL & unmirrored session stay as-is.
    const first = await reconcileContextMirror({ service: store });
    expect(first.ok).toBe(true);
    const pagePath = path.join(vaultDir, "MEMORY/decision_links.md");
    expect(await readFile(pagePath, "utf8")).toContain("https://github.com/deanjstone/agent-memory/issues/119");
    expect(await readFile(pagePath, "utf8")).toContain("`sess-abc` (unmirrored)");

    // Issue closes and is mirrored in ISSUES/, session is mirrored in SESSIONS/.
    await seedVault({
      "ISSUES/agent-memory-119.md":
        "---\nname: agent-memory-119\nurl: https://github.com/deanjstone/agent-memory/issues/119\n---\n\nMirrored issue.\n",
      "SESSIONS/2026-12-08-sess-abc.md": "---\nname: 2026-12-08-sess-abc\nsession_id: sess-abc\n---\n\nMirrored session.\n",
    });

    // Second run (even though row.updated_at did not change!): reconciler upgrades both links in store and mirror.
    const second = await reconcileContextMirror({ service: store });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.written).toBe(1);
    expect(second.diverged).toEqual([]);

    const upgradedDisk = await readFile(pagePath, "utf8");
    expect(upgradedDisk).toContain("- Session: [2026-12-08-sess-abc](../SESSIONS/2026-12-08-sess-abc.md)");
    expect(upgradedDisk).toContain("- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)");
    expect(store.rows[0].content).toContain("- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)");

    // Third run: idempotent, 0 writes, 0 conflicts.
    const third = await reconcileContextMirror({ service: store });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.written).toBe(0);
    expect(third.diverged).toEqual([]);
  });
});

describe("stageMirrorWrite trims optional related links to keep a fitting memory under 5 KB", () => {
  it("trims related links instead of archiving when the body itself fits under 5 KB", async () => {
    const related = Array.from(
      { length: 8 },
      (_, i) => `[Related memory title number ${i} with extra wording](fact_related_${i}.md)`
    ).join(", ");
    const content = [
      "x".repeat(3650),
      "",
      "## Links",
      "",
      `- Related: ${related}`,
      "- Session: unknown",
      "- Issue/PR: unknown",
    ].join("\n");

    const staged = await stageMirrorWrite({
      type: "fact",
      key: "fact/tight-mirror",
      content,
      description: "Tight memory",
      topics: ["homelab"],
    });

    expect(staged.archive).toBeUndefined();
    const written = await readFile(staged.filePath, "utf8");
    expect(Buffer.byteLength(written, "utf8")).toBeLessThanOrEqual(CAP);
    expect(written).toContain("- Session: unknown");
    expect(written).toContain("- Issue/PR: unknown");
    const archiveExists = await stat(path.join(vaultDir, "ARCHIVE/memory/fact_tight_mirror.md")).then(
      () => true,
      () => false
    );
    expect(archiveExists).toBe(false);
  });
});
