// argus#1053: a memory_remember write regenerates the topic hubs it touches in
// the SAME commit as the memory, so the vault lint stays green between the
// nightly vault-maintain runs.
//
// Two layers, both on a throwaway vault and bare remote, never ~/cairn:
//  - orchestration tests drive a stand-in scripts/generate_topic_hubs.py that
//    logs each run, so what the mirror decides (when to run, what to keep, what
//    to do on failure) is checked without the vault's own scripts;
//  - one integration test runs the vault's real generator and vault_lint.py.
//    CI has no copy of them, so it runs only when CAIRN_SCRIPTS_DIR points at
//    a vault's scripts/ directory (a `git archive` of deanjstone/context).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeContextMirror } from "../../src/services/contextMirror.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";

const execFileAsync = promisify(execFile);

const git = async (cwd: string, args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout;

// Rebuilds, for every topic some memory names, a hub listing its memories, as
// the real generator does; also rewrites TOPICS/drift.md and MEMORY.md, the way
// the real one rewrites every stale hub it meets. TOPICS/<slug>.md is a stub
// (no `parent:`) when it is new. `OVER_CAP` makes it report a hub over its cap;
// `FAIL` makes it write garbage into TOPICS/ and exit 1; `LIST_IN_PARENT` makes it
// also rewrite TOPICS/unsorted.md, as the parent of a new stub.
const FAKE_GENERATOR = `#!/usr/bin/env python3
import os, re, sys
from pathlib import Path
root = Path(sys.argv[sys.argv.index("--root") + 1])
with open(os.environ["HUB_RUN_LOG"], "a") as log:
    log.write(" ".join(sys.argv[1:]) + "\\n")
hubs = root / "TOPICS"
hubs.mkdir(exist_ok=True)
if os.environ.get("OLD_GENERATOR") and "--only" in sys.argv:
    sys.stderr.write("generate_topic_hubs.py: error: unrecognized arguments: --only\\n")
    sys.exit(2)
if os.environ.get("FAIL"):
    (hubs / "half-written.md").write_text("garbage\\n")
    (hubs / "homelab.md").write_text("garbage\\n")
    sys.exit(1)
members = {}
for page in sorted((root / "MEMORY").glob("*.md")):
    text = page.read_text()
    block = re.search(r"^topics:\\n((?:  - .*\\n)+)", text, re.M)
    for line in (block.group(1).splitlines() if block else []):
        members.setdefault(line.strip()[2:], []).append(page.stem)
for hub in hubs.glob("*.md"):
    if hub.stem not in ("drift", "unsorted"):
        members.setdefault(hub.stem, [])
for topic, stems in members.items():
    parent = "" if (hubs / f"{topic}.md").exists() else "parent: unsorted\\n"
    existing = (hubs / f"{topic}.md").read_text() if (hubs / f"{topic}.md").exists() else None
    head = existing.split("<!-- generated:start -->")[0] if existing else f"---\\ntype: topic\\n{parent}---\\n# {topic}\\n"
    body = "".join(f"- [[MEMORY/{s}.md]]\\n" for s in stems)
    (hubs / f"{topic}.md").write_text(head + "<!-- generated:start -->\\n" + body + "<!-- generated:end -->\\n")
if os.environ.get("LIST_IN_PARENT"):
    (hubs / "unsorted.md").write_text("---\\ntype: topic\\n---\\n# Unsorted\\n- child ci-runners\\n")
(hubs / "drift.md").write_text("rewritten by an unrelated drift fix\\n")
(root / "MEMORY.md").write_text("# Memory Index\\n- " + ",".join(sorted(members)) + "\\n")
if os.environ.get("SPLIT") and "--split" in sys.argv:
    (hubs / "homelab-docker.md").write_text("---\\ntype: topic\\nparent: homelab\\n---\\n# Docker\\n")
    with open(root / "MEMORY" / "fact_old.md", "a") as retagged:
        retagged.write("retagged\\n")
    print("  split homelab -> homelab-docker (1 memories re-tagged)")
if os.environ.get("RETAG") and "--split" in sys.argv:
    for page in (root / "MEMORY").glob("*.md"):
        text = page.read_text()
        if "  - homelab\\n" in text:
            page.write_text(text.replace("  - homelab\\n", "  - homelab-docker\\n"))
    (hubs / "homelab-docker.md").write_text("---\\ntype: topic\\nparent: homelab\\n---\\n# Docker\\n")
    print("  split homelab -> homelab-docker (1 memories re-tagged)")
if os.environ.get("OVER_CAP"):
    print("  over the 3072 B cap: " + os.environ["OVER_CAP"])
`;

let vaultDir: string;
let remoteDir: string;
let runLog: string;
let prevEnv: Record<string, string | undefined>;

const ENV_KEYS = ["CAIRN_VAULT_PATH", "HUB_RUN_LOG", "FAIL", "OVER_CAP", "LIST_IN_PARENT", "SPLIT", "RETAG", "OLD_GENERATOR"] as const;

async function runs(): Promise<string[]> {
  return (await readFile(runLog, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

async function committedFiles(): Promise<string[]> {
  const out = await git(vaultDir, ["show", "--name-only", "--format=", "origin/main"]);
  return out.split("\n").filter(Boolean).sort();
}

async function seedVault(withGenerator: boolean): Promise<void> {
  await mkdir(path.join(vaultDir, "TOPICS"), { recursive: true });
  await writeFile(
    path.join(vaultDir, "TOPICS", "homelab.md"),
    "---\ntype: topic\n---\n# Homelab\n<!-- generated:start -->\n<!-- generated:end -->\n"
  );
  await writeFile(path.join(vaultDir, "TOPICS", "drift.md"), "stale on purpose\n");
  await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
  if (withGenerator) {
    await mkdir(path.join(vaultDir, "scripts"), { recursive: true });
    await writeFile(path.join(vaultDir, "scripts", "generate_topic_hubs.py"), FAKE_GENERATOR);
  }
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "seed"]);
  await git(vaultDir, ["push", "-q", "origin", "main"]);
}

async function createVault(): Promise<void> {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-hubs-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-hubs-remote-"));
  await git(remoteDir, ["init", "--bare", "-q"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  process.env.CAIRN_VAULT_PATH = vaultDir;
}

beforeEach(async () => {
  prevEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  runLog = path.join(await mkdtemp(path.join(tmpdir(), "mcp-hubs-log-")), "runs.log");
  process.env.HUB_RUN_LOG = runLog;
  delete process.env.FAIL;
  delete process.env.OVER_CAP;
  delete process.env.LIST_IN_PARENT;
  delete process.env.SPLIT;
  delete process.env.RETAG;
  delete process.env.OLD_GENERATOR;
  await createVault();
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }
  await rm(vaultDir, { recursive: true, force: true });
  await rm(remoteDir, { recursive: true, force: true });
  await rm(path.dirname(runLog), { recursive: true, force: true });
});

describe("topic hubs regenerated on memory_remember (argus#1053)", () => {
  describe("with a vault generator", () => {
    beforeEach(() => seedVault(true));

    it("commits the memory, its new topic's stub hub and its existing topic's hub together", async () => {
      const result = await writeContextMirror({
        type: "fact",
        key: "hubs/new",
        content: "Body.",
        topics: ["homelab", "ci-runners"],
      });

      expect(result).toEqual({ ok: true });
      expect(await committedFiles()).toEqual([
        "MEMORY.md",
        "MEMORY/fact_new.md",
        "TOPICS/ci-runners.md",
        "TOPICS/homelab.md",
      ]);
      expect(await readFile(path.join(vaultDir, "TOPICS", "ci-runners.md"), "utf8")).toContain("[[MEMORY/fact_new.md]]");
      expect(await readFile(path.join(vaultDir, "TOPICS", "homelab.md"), "utf8")).toContain("[[MEMORY/fact_new.md]]");
    });

    it("leaves hubs for topics the memory does not touch alone, even when the generator would rewrite them", async () => {
      await writeContextMirror({ type: "fact", key: "hubs/scoped", content: "Body.", topics: ["homelab"] });

      expect(await committedFiles()).not.toContain("TOPICS/drift.md");
      expect(await readFile(path.join(vaultDir, "TOPICS", "drift.md"), "utf8")).toBe("stale on purpose\n");
    });

    it("keeps the hub of a new stub's parent, which lists the stub as a child", async () => {
      // The real generator files a new stub under `unsorted`, so that hub changes too.
      await writeFile(path.join(vaultDir, "TOPICS", "unsorted.md"), "---\ntype: topic\n---\n# Unsorted\n");
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "unsorted hub"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      process.env.LIST_IN_PARENT = "1";

      await writeContextMirror({ type: "fact", key: "hubs/parent", content: "Body.", topics: ["ci-runners"] });

      expect(await committedFiles()).toContain("TOPICS/unsorted.md");
    });

    it("runs the generator once per write, against the vault being written", async () => {
      await writeContextMirror({ type: "fact", key: "hubs/once", content: "Body.", topics: ["homelab"] });
      const log = await runs();
      expect(log).toHaveLength(1);
      expect(log[0]).toMatch(/--apply/);
      expect(log[0]).toMatch(/--root \S+context-publish-/);
      expect(log[0]).toMatch(/--split --only homelab(\s|$)/);
    });

    it("scopes the split to the touched topics and the hubs above them", async () => {
      await writeFile(path.join(vaultDir, "TOPICS", "docker.md"), "---\ntype: topic\nparent: homelab\n---\n# Docker\n");
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "child hub"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);

      await writeContextMirror({ type: "fact", key: "hubs/scope", content: "Body.", topics: ["docker"] });

      expect((await runs())[0]).toMatch(/--split --only docker,homelab(\s|$)/);
    });

    it("commits the sub-hub a split creates and the memories it re-tags with the write", async () => {
      await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
      await writeFile(path.join(vaultDir, "MEMORY", "fact_old.md"), "---\ntype: fact\n---\nOld.\n");
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "an old memory"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);
      process.env.SPLIT = "1";

      const result = await writeContextMirror({ type: "fact", key: "hubs/split", content: "Body.", topics: ["homelab"] });

      expect(result).toEqual({ ok: true });
      expect(await committedFiles()).toEqual(
        expect.arrayContaining(["MEMORY/fact_old.md", "MEMORY/fact_split.md", "TOPICS/homelab-docker.md", "TOPICS/homelab.md"])
      );
      expect(await git(vaultDir, ["status", "--porcelain", "--", "MEMORY", "TOPICS"])).toBe("");
    });

    it("reports success when the split re-tags the page just written (memory-mcp#28)", async () => {
      process.env.RETAG = "1";

      const result = await writeContextMirror({ type: "fact", key: "hubs/retag", content: "Body.", topics: ["homelab"] });

      expect(result).toEqual({ ok: true });
      const published = await git(vaultDir, ["show", "origin/main:MEMORY/fact_retag.md"]);
      expect(published).toContain("  - homelab-docker");
      expect(published).not.toMatch(/^ {2}- homelab$/m);
      expect(published).toContain("Body.");
    });

    it("still fails verification when the page body differs from what was staged", async () => {
      const { verifyStagedWrite } = await import("../../src/services/contextMirror.js");
      const filePath = path.join(vaultDir, "MEMORY", "fact_body.md");
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "---\ntype: fact\n---\nSomeone else's body.\n");

      const failure = await verifyStagedWrite({ filePath, expected: "---\ntype: fact\n---\nBody.\n", changed: true });

      expect(failure).toMatch(/verification failed/);
    });

    it("regenerates without the split when the vault's generator predates --only", async () => {
      process.env.OLD_GENERATOR = "1";
      const result = await writeContextMirror({ type: "fact", key: "hubs/old", content: "Body.", topics: ["homelab"] });

      expect(result).toEqual({ ok: true });
      const log = await runs();
      expect(log).toHaveLength(2);
      expect(log[1]).not.toMatch(/--split|--only/);
      expect(await committedFiles()).toContain("TOPICS/homelab.md");
    });

    it("does not run for an update that leaves the topics as they were", async () => {
      await writeContextMirror({ type: "fact", key: "hubs/update", content: "v1", topics: ["homelab"] });
      await writeContextMirror({ type: "fact", key: "hubs/update", content: "v2", topics: ["homelab"] });
      await writeContextMirror({ type: "fact", key: "hubs/update", content: "v3" });

      expect(await runs()).toHaveLength(1);
      expect(await readFile(path.join(vaultDir, "MEMORY", "fact_update.md"), "utf8")).toContain("v3");
    });

    it("runs again when an update changes the topics, and covers the topic it left", async () => {
      await writeContextMirror({ type: "fact", key: "hubs/move", content: "v1", topics: ["homelab"] });
      await writeContextMirror({ type: "fact", key: "hubs/move", content: "v1", topics: ["ci-runners"] });

      expect(await runs()).toHaveLength(2);
      expect(await committedFiles()).toContain("TOPICS/homelab.md");
      expect(await committedFiles()).toContain("TOPICS/ci-runners.md");
    });

    it("still writes the memory, with a warning and no half-written hubs, when the generator fails", async () => {
      process.env.FAIL = "1";
      const result = await writeContextMirror({ type: "fact", key: "hubs/fail", content: "Body.", topics: ["homelab"] });

      expect(result.ok).toBe(true);
      expect(result.ok && result.hubWarning).toMatch(/topic hubs were not regenerated/);
      // The memory is written and pushed; only its hubs are missing, so it is not "NOT pushed".
      expect(mirrorStatusOf(result)).toBe("written");
      expect(await committedFiles()).toEqual(["MEMORY/fact_fail.md"]);
      expect(await readFile(path.join(vaultDir, "TOPICS", "homelab.md"), "utf8")).not.toContain("garbage");
    });

    it("warns when a touched hub is still over its size cap after the split", async () => {
      process.env.OVER_CAP = "homelab";
      const result = await writeContextMirror({ type: "fact", key: "hubs/cap", content: "Body.", topics: ["homelab"] });

      expect(result.ok && result.hubWarning).toMatch(/homelab.*still over.*size cap/);
      expect(await committedFiles()).toContain("TOPICS/homelab.md");
    });

    it("ignores an over-cap report for a hub the write did not touch", async () => {
      process.env.OVER_CAP = "example-theme-three";
      const result = await writeContextMirror({ type: "fact", key: "hubs/other", content: "Body.", topics: ["homelab"] });

      expect(result).toEqual({ ok: true });
    });
  });

  describe("without a vault generator", () => {
    it("writes the memory and says the hubs were not regenerated", async () => {
      await seedVault(false);
      const result = await writeContextMirror({ type: "fact", key: "hubs/bare", content: "Body.", topics: ["homelab"] });

      expect(result.ok).toBe(true);
      expect(result.ok && result.hubWarning).toMatch(/generate_topic_hubs\.py/);
      expect(await committedFiles()).toEqual(["MEMORY/fact_bare.md"]);
    });
  });
});

const scriptsDir = process.env.CAIRN_SCRIPTS_DIR;

describe.skipIf(!scriptsDir)("against the vault's own generator and lint (set CAIRN_SCRIPTS_DIR)", () => {
  const python = process.env.CAIRN_PYTHON ?? "python3";

  async function lintCounts(): Promise<Record<string, number>> {
    // Exit 1 means a blocking rule fired, which is not what this reads; the counts are.
    const out = await execFileAsync(python, ["scripts/vault_lint.py", "--root", vaultDir], { cwd: vaultDir })
      .then((r) => r.stdout)
      .catch((err: { stdout?: string }) => err.stdout ?? "");
    return Object.fromEntries(
      [...out.matchAll(/^([a-z][a-z-]+)\s+(?:error|warning|info)\s+(\d+)/gm)].map((m) => [m[1], Number(m[2])])
    );
  }

  it("leaves no unreachable-memory and no topic-hub-missing after a write with a new and an existing topic", async () => {
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await cp(scriptsDir as string, path.join(vaultDir, "scripts"), {
      recursive: true,
      filter: (source) => !source.includes("__pycache__"),
    });
    await writeFile(
      path.join(vaultDir, "MEMORY", "fact_seed.md"),
      "---\nname: fact_seed\ndescription: A seed memory\ntype: fact\ntopics:\n  - homelab\n---\n\nSeed.\n"
    );
    await execFileAsync(python, ["scripts/generate_topic_hubs.py", "--apply", "--root", vaultDir], { cwd: vaultDir });
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "seed vault"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);
    const before = await lintCounts();
    expect(before["unreachable-memory"]).toBe(0);

    const result = await writeContextMirror({
      type: "fact",
      key: "hubs/real",
      content: "Written through the mirror.",
      topics: ["homelab", "ci-runners"],
    });

    expect(result.ok).toBe(true);
    const after = await lintCounts();
    expect(after["unreachable-memory"]).toBe(0);
    expect(after["topic-hub-missing"]).toBe(0);
    expect(await stat(path.join(vaultDir, "TOPICS", "ci-runners.md"))).toBeTruthy();
    expect(await committedFiles()).toEqual(
      expect.arrayContaining(["MEMORY/fact_real.md", "TOPICS/ci-runners.md", "TOPICS/homelab.md"])
    );
    // Nothing the write produced is left uncommitted in the live vault.
    expect(await git(vaultDir, ["status", "--porcelain", "--", "MEMORY", "TOPICS", "MEMORY.md"])).toBe("");
  });
});
