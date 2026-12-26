// memory-mcp#120: what a markdown link may name in a real vault, read from its git index. A throwaway
// vault per test, never ~/cairn.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vaultLinkTargets } from "../../src/services/vaultLinkTargets.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;

async function commitFiles(files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
    await writeFile(path.join(vaultDir, rel), body);
  }
  await execFileAsync("git", ["add", "-A"], { cwd: vaultDir });
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-vault-links-"));
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: vaultDir });
});

afterEach(async () => {
  await rm(vaultDir, { recursive: true, force: true });
});

describe("vaultLinkTargets", () => {
  it("knows a page by its file name, with or without the .md, in any case", async () => {
    await commitFiles({ "MEMORY/fact_alpha.md": "---\nname: fact_alpha\n---\nbody\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(targets.fileNamed("fact_alpha")).toBe(true);
    expect(targets.fileNamed("FACT_ALPHA.md")).toBe(true);
    expect(targets.fileNamed("fact_beta")).toBe(false);
  });

  it("knows a page by a path suffix, as Obsidian does", async () => {
    await commitFiles({ "TOPICS/example-theme-one.md": "---\ntype: topic\n---\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(targets.fileNamed("TOPICS/example-theme-one")).toBe(true);
    expect(targets.fileNamed("example-theme-one")).toBe(true);
    expect(targets.fileNamed("other/example-theme-one")).toBe(false);
  });

  it("knows a page whose file name has non-ASCII characters", async () => {
    await commitFiles({ "SOURCES/Your next design system is\u2026 Markdown..md": "source\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(targets.fileNamed("SOURCES/Your next design system is\u2026 Markdown.")).toBe(true);
    expect(targets.fileNamed("Your next design system is\u2026 Markdown.")).toBe(true);
  });

  it("leaves out files under a hidden directory", async () => {
    await commitFiles({ ".stversions/fact_old.md": "old\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(targets.fileNamed("fact_old")).toBe(false);
  });

  it("finds a page by its frontmatter name when the file name differs", async () => {
    await commitFiles({ "MEMORY/weird-file-name.md": "---\nname: fact_real_name\ntype: fact\n---\nbody\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(await targets.frontmatterNamed("fact_real_name")).toBe(true);
    expect(await targets.frontmatterNamed("fact_missing")).toBe(false);
  });

  it("treats a name in regex metacharacters as plain text", async () => {
    await commitFiles({ "MEMORY/a.md": "---\nname: fact_a\n---\n" });
    const targets = await vaultLinkTargets(vaultDir);

    expect(await targets.frontmatterNamed("fact_a.*")).toBe(false);
  });

  it("resolvesHref matches doc-relative and root-relative paths and rejects other folders (memory-mcp#218)", async () => {
    await commitFiles({
      "MEMORY/fact_alpha.md": "---\nname: fact_alpha\n---\nbody\n",
      "ARCHIVE/memory/fact_archived.md": "---\nname: fact_archived\n---\nold\n",
      "TOPICS/example-theme-one.md": "---\ntype: topic\n---\n",
      "SOURCES/A B.md": "source\n",
    });
    const targets = await vaultLinkTargets(vaultDir);

    expect(targets.resolvesHref?.("fact_alpha.md", "MEMORY")).toBe(true);
    expect(targets.resolvesHref?.("FACT_ALPHA.md#section", "MEMORY")).toBe(true);
    expect(targets.resolvesHref?.("MEMORY/fact_alpha.md", "MEMORY")).toBe(true);
    expect(targets.resolvesHref?.("../TOPICS/example-theme-one.md", "MEMORY")).toBe(true);
    expect(targets.resolvesHref?.("../SOURCES/A%20B.md", "MEMORY")).toBe(true);
    // File exists only in ARCHIVE/memory/, not MEMORY/: reachability_lint rejects this link.
    expect(targets.resolvesHref?.("fact_archived.md", "MEMORY")).toBe(false);
    // File exists in MEMORY/, not SOURCES/: reachability_lint rejects this link.
    expect(targets.resolvesHref?.("../SOURCES/fact_alpha.md", "MEMORY")).toBe(false);
  });
});
