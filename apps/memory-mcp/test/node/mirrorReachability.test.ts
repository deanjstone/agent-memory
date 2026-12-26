// argus#380: which store rows have no mirror file the reconciler can reach.
//
// A row whose derived filename does not exist and whose page cannot be found by
// frontmatter name is invisible to every file-based reader, and the reconciler
// will create a duplicate rather than update the page that is actually there.
// This is the check that says how many such rows exist, rather than the two that
// happened to be noticed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditMirrorReachability } from "../../src/services/mirrorReachability.js";
import type { Memory, MemoryType } from "../../src/types.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let prevVaultPath: string | undefined;

function row(key: string, type: MemoryType | null = "pattern"): Memory {
  return {
    id: `id-${key}`,
    key,
    content: "Body.",
    tags: [],
    type,
    created_at: "2026-08-27T00:00:00.000Z",
    updated_at: "2026-08-27T00:00:00.000Z",
    content_hash: null,
    applies_to: null,
  };
}

async function page(file: string, name: string, type = "pattern"): Promise<void> {
  await writeFile(
    path.join(vaultDir, "MEMORY", file),
    `---\nname: ${name}\ndescription: d\ntype: ${type}\n---\n\nBody.\n`,
    "utf8"
  );
}

const store = (rows: Memory[]) => ({ getAllMemories: async () => rows });

describe("auditMirrorReachability", () => {
  beforeEach(async () => {
    vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-reach-vault-"));
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: vaultDir });
    await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: vaultDir });
    await execFileAsync("git", ["config", "user.name", "T"], { cwd: vaultDir });
    prevVaultPath = process.env.CAIRN_VAULT_PATH;
    process.env.CAIRN_VAULT_PATH = vaultDir;
  });

  afterEach(async () => {
    if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVaultPath;
    await rm(vaultDir, { recursive: true, force: true });
  });

  async function commit(): Promise<void> {
    await execFileAsync("git", ["add", "-A"], { cwd: vaultDir });
    await execFileAsync("git", ["commit", "-q", "-m", "pages"], { cwd: vaultDir });
  }

  it("reports a row whose derived file exists as reachable", async () => {
    await page("pattern_plain.md", "pattern_plain");
    await commit();

    const result = await auditMirrorReachability({ service: store([row("plain")]) });

    expect(result.scanned).toBe(1);
    expect(result.unreachable).toEqual([]);
    expect(result.resolvable).toEqual([]);
  });

  it("reports a row resolvable only by frontmatter name, and names the page", async () => {
    await page("pattern_old_slug.md", "legacy-key");
    await commit();

    const result = await auditMirrorReachability({ service: store([row("legacy-key")]) });

    expect(result.unreachable).toEqual([]);
    expect(result.resolvable).toEqual([
      { key: "legacy-key", derived: "pattern_legacy_key.md", page: "pattern_old_slug.md" },
    ]);
  });

  it("reports a row with no page anywhere as unreachable", async () => {
    const result = await auditMirrorReachability({ service: store([row("nothing-on-disk")]) });

    expect(result.resolvable).toEqual([]);
    expect(result.unreachable).toEqual([
      { key: "nothing-on-disk", derived: "pattern_nothing_on_disk.md" },
    ]);
  });

  it("does not resolve across types", async () => {
    await page("reference_other.md", "cross-type", "reference");
    await commit();

    const result = await auditMirrorReachability({ service: store([row("cross-type")]) });

    expect(result.resolvable).toEqual([]);
    expect(result.unreachable.map((u) => u.key)).toEqual(["cross-type"]);
  });

  it("skips rows with no type, which have no mirror file by design", async () => {
    const result = await auditMirrorReachability({ service: store([row("untyped", null)]) });

    expect(result.scanned).toBe(0);
    expect(result.unreachable).toEqual([]);
  });

  it("counts an ambiguous name as unreachable, since a write cannot pick one", async () => {
    await page("pattern_dup_a.md", "ambiguous");
    await page("pattern_dup_b.md", "ambiguous");
    await commit();

    const result = await auditMirrorReachability({ service: store([row("ambiguous")]) });

    expect(result.resolvable).toEqual([]);
    expect(result.unreachable.map((u) => u.key)).toEqual(["ambiguous"]);
  });
});
