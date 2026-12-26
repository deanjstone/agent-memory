// Scope lookup for the SessionStart signal (argus#268).
//
// Reads the vault's mirror files rather than the store, deliberately. The hook
// that consumes this runs before a session starts, must never be slow, and must
// work with no credentials and no network — and context#153 settled that the
// file is the memory and the store is a rebuildable index, so the files are the
// right authority here as well as the fast one.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  countMemoriesForScopes,
  formatScopeSignal,
  scopesForRepo,
} from "../../src/services/scopeIndex.js";

let vaultDir: string;
let prevVaultPath: string | undefined;

async function writeMemory(name: string, frontmatter: string, body = "Body."): Promise<void> {
  await writeFile(
    path.join(vaultDir, "MEMORY", name),
    `---\n${frontmatter}---\n\n${body}\n`,
    "utf8"
  );
}

describe("scopeIndex", () => {
  beforeEach(async () => {
    vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-scope-vault-"));
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    prevVaultPath = process.env.CAIRN_VAULT_PATH;
    process.env.CAIRN_VAULT_PATH = vaultDir;
  });

  afterEach(async () => {
    if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVaultPath;
    await rm(vaultDir, { recursive: true, force: true });
  });

  it("counts only memories whose applies_to intersects the requested scopes", async () => {
    await writeMemory("pattern_a.md", "name: pattern_a\ntype: pattern\napplies_to:\n  - argus\n");
    await writeMemory("pattern_b.md", "name: pattern_b\ntype: pattern\napplies_to:\n  - budget\n");
    await writeMemory("pattern_c.md", "name: pattern_c\ntype: pattern\n");

    const result = await countMemoriesForScopes(["argus"]);

    expect(result.matched.map((m) => m.name)).toEqual(["pattern_a"]);
    expect(result.count).toBe(1);
  });

  it("matches on any one scope, not all of them", async () => {
    await writeMemory(
      "pattern_multi.md",
      "name: pattern_multi\ntype: pattern\napplies_to:\n  - homelab\n  - windows\n"
    );

    const result = await countMemoriesForScopes(["wsl2", "windows"]);

    expect(result.count).toBe(1);
  });

  it("ignores a memory with no applies_to at all", async () => {
    await writeMemory("pattern_plain.md", "name: pattern_plain\ntype: pattern\n");

    const result = await countMemoriesForScopes(["argus", "all-repos", "wsl2"]);

    expect(result.count).toBe(0);
  });

  it("returns zero rather than throwing when the memory directory is absent", async () => {
    await rm(path.join(vaultDir, "MEMORY"), { recursive: true, force: true });

    const result = await countMemoriesForScopes(["argus"]);

    expect(result.count).toBe(0);
    expect(result.scanned).toBe(0);
  });

  it("ignores an applies_to that is prose rather than a list", async () => {
    await writeMemory(
      "pattern_prose.md",
      "name: pattern_prose\ntype: pattern\napplies_to: all repos really\n"
    );

    const result = await countMemoriesForScopes(["argus", "all-repos"]);

    expect(result.count).toBe(0);
  });

  it("reads applies_to only from frontmatter, never from the body", async () => {
    await writeMemory(
      "pattern_body.md",
      "name: pattern_body\ntype: pattern\n",
      "applies_to:\n  - argus\n"
    );

    const result = await countMemoriesForScopes(["argus"]);

    expect(result.count).toBe(0);
  });

  it("matches case-insensitively on the requested scope, since repo names vary in case", async () => {
    await writeMemory("pattern_case.md", "name: pattern_case\ntype: pattern\napplies_to:\n  - argus-config\n");

    const result = await countMemoriesForScopes(["Argus-Config"]);

    expect(result.count).toBe(1);
  });

  it.each(["argus-config", "config"])("counts the config repo's memories under both its names when asked for %s", async (repo) => {
    await writeMemory("pattern_old.md", "name: pattern_old\ntype: pattern\napplies_to:\n  - argus-config\n");
    await writeMemory("pattern_new.md", "name: pattern_new\ntype: pattern\napplies_to:\n  - config\n");
    await writeMemory("pattern_other.md", "name: pattern_other\ntype: pattern\napplies_to:\n  - argus\n");

    const result = await countMemoriesForScopes(scopesForRepo(repo, "wsl2"), repo);

    expect(result.count).toBe(2);
    expect(result.repoCount).toBe(2);
  });

  it("reports how many files it scanned, so an empty vault is distinguishable from no matches", async () => {
    await writeMemory("pattern_a.md", "name: pattern_a\ntype: pattern\napplies_to:\n  - argus\n");
    await writeMemory("pattern_b.md", "name: pattern_b\ntype: pattern\n");

    const result = await countMemoriesForScopes(["nothing-matches-this"]);

    expect(result.count).toBe(0);
    expect(result.scanned).toBe(2);
  });

  it("scopesForRepo pairs the repo with all-repos and the machine domain", () => {
    expect(scopesForRepo("argus", "wsl2")).toEqual(["argus", "all-repos", "wsl2"]);
  });

  it("scopesForRepo omits the repo when there is none, keeping the domain scopes", () => {
    expect(scopesForRepo(null, "homelab")).toEqual(["all-repos", "homelab"]);
  });

  it("scopesForRepo rejects a domain that is not a known broad domain", () => {
    expect(() => scopesForRepo("argus", "mainframe")).toThrow(/broad domain/);
  });

  it("parses the scalar form, which is how most of the corpus writes it", async () => {
    await writeMemory(
      "pattern_scalar.md",
      "name: pattern_scalar\ntype: pattern\napplies_to: all-repos\noriginSessionId: abc\n"
    );

    const result = await countMemoriesForScopes(["all-repos"]);

    expect(result.count).toBe(1);
    expect(result.matched[0].scopes).toEqual(["all-repos"]);
  });

  it("parses the inline flow-list form", async () => {
    await writeMemory(
      "pattern_flow.md",
      "name: pattern_flow\ntype: pattern\napplies_to: [wsl2, homelab]\n"
    );

    const result = await countMemoriesForScopes(["homelab"]);

    expect(result.count).toBe(1);
    expect(result.matched[0].scopes).toEqual(["wsl2", "homelab"]);
  });

  it("still rejects scalar prose, which validates as neither domain nor repo name", async () => {
    await writeMemory(
      "pattern_prose2.md",
      "name: pattern_prose2\ntype: pattern\napplies_to: all repos really\n"
    );

    const result = await countMemoriesForScopes(["all-repos", "argus"]);

    expect(result.count).toBe(0);
  });

  it("separates repo matches from broad-domain matches", async () => {
    await writeMemory("pattern_repo.md", "name: pattern_repo\ntype: pattern\napplies_to:\n  - argus\n");
    await writeMemory("pattern_dom.md", "name: pattern_dom\ntype: pattern\napplies_to:\n  - wsl2\n");
    await writeMemory("pattern_all.md", "name: pattern_all\ntype: pattern\napplies_to: all-repos\n");

    const result = await countMemoriesForScopes(scopesForRepo("argus", "wsl2"), "argus");

    expect(result.count).toBe(3);
    expect(result.repoCount).toBe(1);
  });

  it("formatScopeSignal prints nothing at all when the count is zero", () => {
    expect(formatScopeSignal({ matched: [], count: 0, repoCount: 0, scanned: 40 }, "argus")).toBe("");
  });

  it("formatScopeSignal does not claim entries are tagged for the repo when none are", () => {
    const line = formatScopeSignal({ matched: [], count: 8, repoCount: 0, scanned: 40 }, "argus");
    expect(line).toBe("Memory (scope): 8 entries apply to this machine.");
    expect(line).not.toContain("argus");
  });

  it("formatScopeSignal leads with the repo count when there is one", () => {
    const line = formatScopeSignal({ matched: [], count: 8, repoCount: 2, scanned: 40 }, "argus");
    expect(line).toBe("Memory (scope): 2 entries tagged for argus, 6 more for this machine.");
  });

  it("formatScopeSignal uses the singular on both halves", () => {
    const line = formatScopeSignal({ matched: [], count: 2, repoCount: 1, scanned: 40 }, "argus");
    expect(line).toBe("Memory (scope): 1 entry tagged for argus, 1 more for this machine.");
  });

  it("formatScopeSignal omits the second half when every match is the repo's", () => {
    const line = formatScopeSignal({ matched: [], count: 2, repoCount: 2, scanned: 40 }, "argus");
    expect(line).toBe("Memory (scope): 2 entries tagged for argus.");
  });

  it("formatScopeSignal says this machine when there is no repo to name", () => {
    const line = formatScopeSignal({ matched: [], count: 1, repoCount: 0, scanned: 40 }, null);
    expect(line).toBe("Memory (scope): 1 entry applies to this machine.");
  });
});
