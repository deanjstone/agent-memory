// Real-filesystem, real-git round-trip tests for the CONTEXT disk mirror.
// Uses a throwaway temp directory (with a local bare "origin" so `git push`
// has somewhere to go) as the vault root — never ~/cairn — so these never
// touch the user's actual memory vault. See docs/decisions/adr-003.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  writeContextMirror,
  deleteContextMirror,
  commitContextMirror,
  withPublishedVault,
} from "../../src/services/contextMirror.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";
import { readFrontmatter, unquoteYamlScalar } from "../../src/utils/frontmatter.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let remoteDir: string;
let prevVaultPath: string | undefined;

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function revParse(cwd: string, ref: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", ref], { cwd });
  return stdout.trim();
}

async function gitPathExists(cwd: string, name: string): Promise<boolean> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--git-path", name], { cwd });
  return stat(path.resolve(cwd, stdout.trim())).then(
    () => true,
    () => false
  );
}

async function symbolicRef(cwd: string): Promise<string | null> {
  return execFileAsync("git", ["symbolic-ref", "-q", "HEAD"], { cwd }).then(
    ({ stdout }) => stdout.trim(),
    () => null
  );
}

async function stagedPaths(cwd: string): Promise<string[]> {
  const { stdout } = await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd });
  return stdout.split("\n").filter(Boolean);
}

// Two branches editing the same line of one file, so either combining step
// stops on a conflict and leaves its in-progress state behind.
async function divergeOnOneFile(cwd: string): Promise<void> {
  await writeFile(path.join(cwd, "conflict.txt"), "base\n");
  await git(cwd, ["add", "conflict.txt"]);
  await git(cwd, ["commit", "-q", "-m", "base"]);
  await git(cwd, ["checkout", "-q", "-b", "side"]);
  await writeFile(path.join(cwd, "conflict.txt"), "side\n");
  await git(cwd, ["commit", "-q", "-am", "side"]);
  await git(cwd, ["checkout", "-q", "main"]);
  await writeFile(path.join(cwd, "conflict.txt"), "main\n");
  await git(cwd, ["commit", "-q", "-am", "main"]);
}

async function startConflictingRebase(cwd: string): Promise<void> {
  await divergeOnOneFile(cwd);
  await expect(git(cwd, ["rebase", "side"])).rejects.toThrow();
}

async function startConflictingMerge(cwd: string): Promise<void> {
  await divergeOnOneFile(cwd);
  await expect(git(cwd, ["merge", "side"])).rejects.toThrow();
}

describe("contextMirror", () => {
  beforeEach(async () => {
    vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-server-vault-"));
    remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-server-remote-"));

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
    process.env.CAIRN_VAULT_PATH = vaultDir;
  });

  afterEach(async () => {
    if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVaultPath;
    await rm(vaultDir, { recursive: true, force: true });
    await rm(remoteDir, { recursive: true, force: true });
  });

  describe("update reasons (context#214)", () => {
    async function lastCommitMessage(): Promise<string> {
      const { stdout } = await execFileAsync("git", ["log", "-1", "--format=%B", "origin/main"], { cwd: vaultDir });
      return stdout.trim();
    }

    it("writes the reason into the mirror commit's body", async () => {
      await writeContextMirror({ type: "pattern", key: "test/with-reason", content: "v1" });
      await writeContextMirror({
        type: "pattern",
        key: "test/with-reason",
        content: "v2",
        reason: "v1 was wrong about the timeout",
      });

      const message = await lastCommitMessage();
      expect(message.split("\n")[0]).toBe("memory: pattern/test/with-reason via memory_remember");
      expect(message).toContain("\n\nreason: v1 was wrong about the timeout");
    });

    it("keeps the subject-only message when no reason is given", async () => {
      await writeContextMirror({ type: "pattern", key: "test/no-reason", content: "v1" });
      expect(await lastCommitMessage()).toBe("memory: pattern/test/no-reason via memory_remember");
    });
  });

  describe("writes into MEMORY/ (ADR-009)", () => {
    it("writes a new memory straight into MEMORY/ with its topics, and no index line", async () => {
      const result = await writeContextMirror({
        type: "pattern",
        key: "test/brand-new",
        content: "A brand new memory.",
        description: "Brand new",
        topics: ["homelab"],
      });

      expect(result).toEqual({ ok: true });

      const page = await readFile(path.join(vaultDir, "MEMORY", "pattern_brand_new.md"), "utf8");
      expect(page).toContain("A brand new memory.");
      expect(readFrontmatter(page).list("topics")).toEqual(["homelab"]);
      expect(await readFile(path.join(vaultDir, "MEMORY.md"), "utf8")).toBe("# Memory Index\n");
    });

    it("commits the written file — a write outside the git-add scope is lost, not merely unindexed", async () => {
      // context#150 called this the more dangerous failure: the memory looks
      // written and is gone at the next checkout.
      await writeContextMirror({ type: "pattern", key: "test/written-committed", content: "Body." });

      const { stdout } = await execFileAsync(
        "git",
        ["ls-files", "--", "MEMORY/pattern_written_committed.md"],
        { cwd: vaultDir }
      );
      expect(stdout.trim()).toBe("MEMORY/pattern_written_committed.md");
    });

    it("updates an existing memory in place, never writing a second copy", async () => {
      await writeContextMirror({ type: "pattern", key: "test/update-in-place", content: "v1", topics: ["homelab"] });

      const result = await writeContextMirror({
        type: "pattern",
        key: "test/update-in-place",
        content: "v2",
        topics: ["homelab"],
      });

      expect(result).toEqual({ ok: true });
      const page = await readFile(path.join(vaultDir, "MEMORY", "pattern_update_in_place.md"), "utf8");
      expect(page).toContain("v2");
      expect(page).not.toContain("v1");
      expect(await readdir(path.join(vaultDir, "MEMORY"))).toEqual(["pattern_update_in_place.md"]);
    });

    it("emits no singular `topic:` key", async () => {
      await writeContextMirror({ type: "pattern", key: "test/no-topic-key", content: "v1", topics: ["homelab"] });

      const page = await readFile(path.join(vaultDir, "MEMORY", "pattern_no_topic_key.md"), "utf8");
      expect(page).not.toMatch(/^topic:/m);
    });
  });

  // Regression: commitAndPush() used to `git commit` on whatever branch was
  // checked out and then `git push origin main` — which pushes the local main
  // ref, not HEAD. On any other branch that push was a silent no-op, the commit
  // never reached main, and mirror_status still said "written".
  // Publish, then reveal (argus#437): the write is committed in a scratch
  // worktree and pushed to main from there, so a vault checked out on another
  // branch no longer strands the memory off main. The branch is left exactly as
  // it was, and the warning says the live vault was not updated.
  it("on a non-main branch, publishes to main, leaves the branch alone, and says so", async () => {
    await git(vaultDir, ["checkout", "-q", "-b", "session/some-branch"]);
    const branchBefore = await revParse(vaultDir, "HEAD");
    const mainBefore = await revParse(vaultDir, "main");

    const result = await writeContextMirror({
      type: "pattern",
      key: "test/branch-guard",
      content: "Written while the vault was on a feature branch.",
      description: "Branch guard test",
      topics: ["homelab"],
    });

    expect(result.ok).toBe(true);
    // Published but not revealed is its own status: the memory IS on main, so
    // it must not read as "not pushed" (2026-10-05, a diverged WSL2 vault).
    expect(result.ok && result.warning).toBeUndefined();
    expect(result.ok && result.revealWarning).toMatch(/session\/some-branch/);
    expect(mirrorStatusOf(result)).toBe("published-not-revealed");

    // The checked-out branch and its working tree are untouched.
    expect(await revParse(vaultDir, "HEAD")).toEqual(branchBefore);
    const inLiveTree = await readFile(path.join(vaultDir, "MEMORY", "pattern_branch_guard.md"), "utf8").catch(
      () => null
    );
    expect(inLiveTree).toBeNull();

    // The memory is on main at the remote.
    expect(await revParse(remoteDir, "main")).not.toEqual(mainBefore);
    const { stdout } = await execFileAsync("git", ["show", "main:MEMORY/pattern_branch_guard.md"], {
      cwd: remoteDir,
    });
    expect(stdout).toContain("Written while the vault was on a feature branch.");
  });

  it("on main, still pushes to the remote as before", async () => {
    const result = await writeContextMirror({
      type: "pattern",
      key: "test/main-push",
      content: "Written on main.",
      topics: ["homelab"],
    });

    expect(result).toEqual({ ok: true });
    expect(await revParse(remoteDir, "main")).toEqual(await revParse(vaultDir, "HEAD"));
  });

  // argus#589: a reconciler run with nothing to commit, on a live vault holding
  // a local commit kb-sync has not pushed yet (kb-auto-commit's SessionEnd
  // drift), reported "the live vault has diverged" — though the vault already
  // contains everything on origin/main and there is nothing to reveal.
  it("does not report divergence when the live vault is only ahead of origin and nothing was published", async () => {
    await writeFile(path.join(vaultDir, "local.md"), "committed here, not pushed yet\n");
    await git(vaultDir, ["add", "local.md"]);
    await git(vaultDir, ["commit", "-q", "-m", "local drift"]);
    const before = await revParse(vaultDir, "HEAD");

    const { revealWarning } = await withPublishedVault(async () => commitContextMirror("memory: nothing to do"));

    expect(revealWarning).toBeUndefined();
    expect(await revParse(vaultDir, "HEAD")).toBe(before);
  });

  it("still reports divergence when the live vault and origin each hold commits the other lacks", async () => {
    const otherDir = await mkdtemp(path.join(tmpdir(), "mcp-server-other-"));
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
    await writeFile(path.join(vaultDir, "local.md"), "ours\n");
    await git(vaultDir, ["add", "local.md"]);
    await git(vaultDir, ["commit", "-q", "-m", "ours"]);

    const { revealWarning } = await withPublishedVault(async () => commitContextMirror("memory: nothing to do"));

    expect(revealWarning).toMatch(/has diverged/);
  });

  it("maps each mirror result to the status the tool reports", () => {
    expect(mirrorStatusOf({ ok: true })).toBe("written");
    expect(mirrorStatusOf({ ok: true, warning: "committed on a branch, not pushed" })).toBe("written-not-pushed");
    expect(mirrorStatusOf({ ok: true, revealWarning: "live vault has diverged" })).toBe("published-not-revealed");
    expect(mirrorStatusOf({ ok: true, warning: "not pushed", revealWarning: "diverged" })).toBe("written-not-pushed");
    expect(mirrorStatusOf({ ok: false, error: "boom" })).toBe("failed");
  });

  describe("commitContextMirror", () => {
    // The reconciler batches many mirror writes behind one of these, and reports
    // to its operator whether a commit happened. That report is only worth
    // anything if it comes from git rather than from the caller's expectations —
    // a concurrent writer touching the same vault can leave this a no-op.
    it("reports committed: false when nothing is staged", async () => {
      // A write first, so MEMORY exists — `git add -- MEMORY` needs the
      // path to exist, and every real caller stages through a mirror write.
      await writeContextMirror({ type: "pattern", key: "test/already-committed", content: "Body." });
      const before = await revParse(vaultDir, "HEAD");

      const result = await commitContextMirror("memory: nothing to do");

      expect(result.committed).toBe(false);
      expect(result.warning).toBeUndefined();
      expect(await revParse(vaultDir, "HEAD")).toBe(before);
    });

    it("reports committed: true and pushes when there is something to commit", async () => {
      await writeContextMirror({ type: "pattern", key: "test/commit-contract", content: "Body." });
      await writeFile(path.join(vaultDir, "MEMORY", "pattern_commit_contract.md"), "changed by hand\n");

      const result = await commitContextMirror("memory: a real change");

      expect(result.committed).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(await revParse(remoteDir, "main")).toBe(await revParse(vaultDir, "main"));
    });

    // argus#429: the retry path ran `git pull --rebase` and, when that
    // conflicted, exited with the rebase still in progress — leaving the vault
    // detached for the next run to commit onto.
    it("aborts a conflicting rebase instead of leaving the vault mid-rebase", async () => {
      await writeContextMirror({ type: "pattern", key: "test/rebase-conflict", content: "Base." });
      const page = path.join("MEMORY", "pattern_rebase_conflict.md");

      const otherDir = await mkdtemp(path.join(tmpdir(), "mcp-server-other-"));
      try {
        await git(otherDir, ["clone", "-q", remoteDir, "."]);
        await git(otherDir, ["config", "user.email", "other@example.com"]);
        await git(otherDir, ["config", "user.name", "Other"]);
        await writeFile(path.join(otherDir, page), "theirs\n");
        await git(otherDir, ["commit", "-q", "-am", "theirs"]);
        await git(otherDir, ["push", "-q", "origin", "main"]);
      } finally {
        await rm(otherDir, { recursive: true, force: true });
      }

      await writeFile(path.join(vaultDir, page), "ours\n");
      await expect(commitContextMirror("memory: ours")).rejects.toThrow(/aborted/);

      expect(await gitPathExists(vaultDir, "rebase-merge")).toBe(false);
      expect(await gitPathExists(vaultDir, "rebase-apply")).toBe(false);
      expect(await symbolicRef(vaultDir)).toBe("refs/heads/main");
      expect(await readFile(path.join(vaultDir, page), "utf8")).toBe("ours\n");
    });

    it("refuses to commit on a detached HEAD, and stages nothing", async () => {
      await writeContextMirror({ type: "pattern", key: "test/detached", content: "Body." });
      await git(vaultDir, ["checkout", "-q", "--detach"]);
      const before = await revParse(vaultDir, "HEAD");
      await writeFile(path.join(vaultDir, "MEMORY", "pattern_detached.md"), "changed while detached\n");

      const result = await commitContextMirror("memory: detached");

      expect(result.committed).toBe(false);
      expect(result.warning).toMatch(/detached/);
      expect(await revParse(vaultDir, "HEAD")).toBe(before);
      expect(await stagedPaths(vaultDir)).toEqual([]);
    });

    it("refuses to commit while a rebase is in progress", async () => {
      await startConflictingRebase(vaultDir);
      const before = await revParse(vaultDir, "HEAD");

      const result = await commitContextMirror("memory: mid-rebase");

      expect(result.committed).toBe(false);
      expect(result.warning).toMatch(/rebase in progress/);
      expect(await revParse(vaultDir, "HEAD")).toBe(before);
    });

    it("refuses to commit while a merge is in progress", async () => {
      await startConflictingMerge(vaultDir);
      const before = await revParse(vaultDir, "HEAD");

      const result = await commitContextMirror("memory: mid-merge");

      expect(result.committed).toBe(false);
      expect(result.warning).toMatch(/merge in progress/);
      expect(await revParse(vaultDir, "HEAD")).toBe(before);
    });
  });
  // context#161: nested `metadata:` blocks render poorly in Obsidian's property
  // editor, so the mirror writes a flat frontmatter block. `type` moves to the
  // top level, where real OKF puts it anyway (MEMORY/reference_example.md).
  it("writes flat frontmatter with a top-level type, not a nested metadata block", async () => {
    const result = await writeContextMirror({
      type: "pattern",
      key: "test/flat-frontmatter",
      content: "Body content.",
      description: "Flat frontmatter test",
      topics: ["homelab"],
    });

    expect(result).toEqual({ ok: true });

    const memoryFile = await readFile(
      path.join(vaultDir, "MEMORY", "pattern_flat_frontmatter.md"),
      "utf8",
    );

    expect(memoryFile).toBe(
      "---\nname: pattern_flat_frontmatter\ndescription: Flat frontmatter test\ntype: pattern\ntopics:\n  - homelab\n---\n\nBody content.\n",
    );
    expect(memoryFile).not.toContain("metadata:");
  });

  it("writes lifecycle metadata as flat frontmatter fields", async () => {
    await writeContextMirror({
      type: "fact",
      key: "test/lifecycle-frontmatter",
      content: "Body content.",
      topics: ["homelab"],
      status: "superseded",
      staleAfter: "2026-12-07",
      supersededBy: "fact_replacement",
      supersededAt: "2026-12-06T10:00:00Z",
    });

    const memoryFile = await readFile(path.join(vaultDir, "MEMORY", "fact_lifecycle_frontmatter.md"), "utf8");
    expect(memoryFile).toContain("status: superseded\nstale_after: \"2026-12-07\"\nsuperseded_by: fact_replacement\nsuperseded_at: 2026-12-06T10:00:00Z");
  });

  // argus#819: `description: ${text}` is invalid strict YAML when the text holds
  // `: ` or opens with `*`, `&` or a quote (115 vault files, context#294), and
  // the context repo's lint now rejects such a file. The mirror quotes exactly
  // those, as a YAML double-quoted scalar (JSON.stringify output is one).
  describe("description quoting (argus#819)", () => {
    const pageFor = (slug: string) => path.join(vaultDir, "MEMORY", `pattern_${slug}.md`);

    async function writeDescription(slug: string, description: string): Promise<string> {
      const result = await writeContextMirror({
        type: "pattern",
        key: `test/${slug}`,
        content: "Body content.",
        description,
        topics: ["homelab"],
      });
      expect(result).toEqual({ ok: true });
      return readFile(pageFor(slug), "utf8");
    }

    it.each([
      ["a colon-space", "colon", "Rule: always branch first", '"Rule: always branch first"'],
      ["a leading asterisk", "star", "*Starred* summary", '"*Starred* summary"'],
      ["a leading ampersand", "amp", "&anchor-like summary", '"&anchor-like summary"'],
      ["a leading quoted word", "lead_quote", '"Quoted" word first', '"\\"Quoted\\" word first"'],
      ["an embedded quote and backslash", "escapes", 'Run a\\b: say "hi"', '"Run a\\\\b: say \\"hi\\""'],
    ])("quotes a description with %s", async (_label, slug, description, quoted) => {
      const file = await writeDescription(slug, description);

      expect(file).toContain(`\ndescription: ${quoted}\ntype: pattern\n`);
      // Quotes are kept by scalar() — the mirror writes the value back — and
      // unquoteYamlScalar is what recovers the text.
      expect(unquoteYamlScalar(readFrontmatter(file).scalar("description") ?? "")).toBe(description);
    });

    it("leaves a plain, valid description unquoted", async () => {
      const file = await writeDescription("plain", "Use pnpm, not npm - it's the house style (see issue 4)");

      expect(file).toContain("\ndescription: Use pnpm, not npm - it's the house style (see issue 4)\ntype: pattern\n");
    });

    it("is byte-stable: rewriting an already-quoted memory changes nothing", async () => {
      const first = await writeDescription("stable", "Rule: always branch first");
      const head = await revParse(remoteDir, "main");

      const second = await writeDescription("stable", "Rule: always branch first");

      expect(second).toBe(first);
      expect(await revParse(remoteDir, "main")).toBe(head);
    });

    it("keeps an existing quoted spelling instead of re-spelling it", async () => {
      // context#294 may have quoted a file in a style other than JSON's.
      await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
      const existing =
        "---\nname: pattern_single\ndescription: 'Rule: it''s quoted'\ntype: pattern\ntopics:\n  - homelab\n---\n\nBody content.\n";
      await writeFile(pageFor("single"), existing, "utf8");
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "quoted by hand"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);

      const after = await writeDescription("single", "Rule: it's quoted");

      expect(after).toBe(existing);
    });

    it("repairs an existing plain description that is invalid YAML", async () => {
      await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
      await writeFile(
        pageFor("broken"),
        "---\nname: pattern_broken\ndescription: Rule: unquoted\ntype: pattern\ntopics:\n  - homelab\n---\n\nBody content.\n",
        "utf8",
      );
      await git(vaultDir, ["add", "-A"]);
      await git(vaultDir, ["commit", "-q", "-m", "written before argus#819"]);
      await git(vaultDir, ["push", "-q", "origin", "main"]);

      const after = await writeDescription("broken", "Rule: unquoted");

      expect(after).toContain('\ndescription: "Rule: unquoted"\n');
    });
  });

  // argus#268: `applies_to` is a frontmatter field, not prose in the body.
  // Same flatness rule as `type` above — a top-level key holding a YAML block
  // sequence, never nested under `metadata:`.
  describe("applies_to frontmatter", () => {
    it("writes the scopes as a flat top-level YAML list", async () => {
      const result = await writeContextMirror({
        type: "pattern",
        key: "test/applies-to-list",
        content: "Body content.",
        description: "Applies-to test",
        topics: ["homelab"],
        appliesTo: ["argus", "wsl2"],
      });

      expect(result).toEqual({ ok: true });

      const memoryFile = await readFile(
        path.join(vaultDir, "MEMORY", "pattern_applies_to_list.md"),
        "utf8",
      );

      expect(memoryFile).toBe(
        "---\nname: pattern_applies_to_list\ndescription: Applies-to test\ntype: pattern\ntopics:\n  - homelab\n" +
          "applies_to:\n  - argus\n  - wsl2\n---\n\nBody content.\n",
      );
      expect(memoryFile).not.toContain("metadata:");
    });

    // An `applies_to:` key with nothing after it is the shape the prose-era
    // vault already contains, and it parses as null. Emitting it for every
    // unscoped memory would make "no scope stated" indistinguishable from a
    // deliberate empty one.
    it("omits the key entirely when no scopes are given", async () => {
      await writeContextMirror({
        type: "pattern",
        key: "test/unscoped-memory",
        content: "Body content.",
        description: "No scopes",
        topics: ["homelab"],
      });

      const memoryFile = await readFile(
        path.join(vaultDir, "MEMORY", "pattern_unscoped_memory.md"),
        "utf8",
      );

      expect(memoryFile).not.toContain("applies_to");
      expect(memoryFile).toBe(
        "---\nname: pattern_unscoped_memory\ndescription: No scopes\ntype: pattern\ntopics:\n  - homelab\n---\n\nBody content.\n",
      );
    });

    // The ADR-006 hash covers the body below the frontmatter only, so a memory
    // gaining or losing scopes must not change it — otherwise every scoped
    // memory would become a permanent deletion refusal the moment this field
    // was added to it.
    it("leaves the body below the frontmatter byte-identical", async () => {
      await writeContextMirror({
        type: "pattern",
        key: "test/applies-to-body",
        content: "Body content.",
        description: "Body check",
        topics: ["homelab"],
      });
      const withoutScopes = await readFile(
        path.join(vaultDir, "MEMORY", "pattern_applies_to_body.md"),
        "utf8",
      );

      await writeContextMirror({
        type: "pattern",
        key: "test/applies-to-body",
        content: "Body content.",
        description: "Body check",
        topics: ["homelab"],
        appliesTo: ["all-repos"],
      });
      const withScopes = await readFile(
        path.join(vaultDir, "MEMORY", "pattern_applies_to_body.md"),
        "utf8",
      );

      expect(readFrontmatter(withScopes).body).toBe(readFrontmatter(withoutScopes).body);
      expect(withScopes).not.toBe(withoutScopes);
    });
  });

  // ADR-006 replaced the computed path with a lookup by frontmatter `name`,
  // shared by both executors. A filing agent can move a page anywhere, so a
  // memory's location is not derivable from its key — and a forget that cannot find its file is a forget that
  // silently leaves it behind.
  it("deletes a memory whose page has been moved out of MEMORY", async () => {
    await writeContextMirror({
      type: "pattern",
      key: "test/moved-then-forgotten",
      content: "Filed somewhere else.",
      topics: ["homelab"],
    });

    const from = path.join(vaultDir, "MEMORY", "pattern_moved_then_forgotten.md");
    const to = path.join(vaultDir, "06.REFERENCE", "pattern_moved_then_forgotten.md");
    await mkdir(path.dirname(to), { recursive: true });
    await execFileAsync("git", ["mv", path.relative(vaultDir, from), path.relative(vaultDir, to)], {
      cwd: vaultDir,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "filed"], { cwd: vaultDir });

    const result = await deleteContextMirror({ type: "pattern", key: "test/moved-then-forgotten" });

    expect(result).toEqual({ ok: true });
    expect(await readFile(to, "utf8").catch(() => null)).toBeNull();
  });

  it("refuses a delete when two pages claim the same name, rather than guessing", async () => {
    await writeContextMirror({
      type: "pattern",
      key: "test/two-claimants",
      content: "Original.",
      topics: ["homelab"],
    });

    const original = path.join(vaultDir, "MEMORY", "pattern_two_claimants.md");
    const copy = path.join(vaultDir, "pattern_two_claimants_copy.md");
    await writeFile(copy, await readFile(original, "utf8"));
    await execFileAsync("git", ["add", "-A"], { cwd: vaultDir });
    await execFileAsync("git", ["commit", "-q", "-m", "second claimant"], { cwd: vaultDir });

    const result = await deleteContextMirror({ type: "pattern", key: "test/two-claimants" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/refusing to delete/i);
    expect(await readFile(original, "utf8").catch(() => null)).not.toBeNull();
    expect(await readFile(copy, "utf8").catch(() => null)).not.toBeNull();
  });
});
