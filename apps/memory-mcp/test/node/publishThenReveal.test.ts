// Publish, then reveal (argus#437, #438, #436): a mirror write is committed and
// pushed from a scratch worktree before the live vault changes, so Syncthing —
// which replicates the live working tree between machines — can only ever carry
// bytes that already exist on origin. The live vault is then fast-forwarded,
// absorbing files another machine's Syncthing delivered ahead of git.
//
// Real git against a local bare origin, never ~/cairn.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeContextMirror } from "../../src/services/contextMirror.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let remoteDir: string;
let otherDir: string;
let prevVaultPath: string | undefined;
let prevAbsorbLib: string | undefined;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function porcelain(cwd: string): Promise<string> {
  return git(cwd, ["status", "--porcelain"]);
}

// Another machine: commits and pushes a file, and returns its bytes so a test
// can play Syncthing by copying them into the live vault ahead of the fetch.
async function pushFromOtherMachine(rel: string, contents: string): Promise<void> {
  await git(otherDir, ["pull", "-q", "--ff-only", "origin", "main"]);
  await mkdir(path.dirname(path.join(otherDir, rel)), { recursive: true });
  await writeFile(path.join(otherDir, rel), contents, "utf8");
  await git(otherDir, ["add", "--", rel]);
  await git(otherDir, ["commit", "-q", "-m", `other: ${rel}`]);
  await git(otherDir, ["push", "-q", "origin", "main"]);
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "ptr-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "ptr-remote-"));
  otherDir = await mkdtemp(path.join(tmpdir(), "ptr-other-"));

  await git(remoteDir, ["init", "--bare", "-q", "-b", "main"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "init"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  await git(vaultDir, ["push", "-q", "-u", "origin", "main"]);

  await git(tmpdir(), ["clone", "-q", remoteDir, otherDir]);
  await git(otherDir, ["config", "user.email", "other@example.com"]);
  await git(otherDir, ["config", "user.name", "Other"]);

  prevVaultPath = process.env.CAIRN_VAULT_PATH;
  prevAbsorbLib = process.env.KB_ABSORB_LIB;
  process.env.CAIRN_VAULT_PATH = vaultDir;
});

afterEach(async () => {
  if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
  else process.env.CAIRN_VAULT_PATH = prevVaultPath;
  if (prevAbsorbLib === undefined) delete process.env.KB_ABSORB_LIB;
  else process.env.KB_ABSORB_LIB = prevAbsorbLib;
  for (const dir of [vaultDir, remoteDir, otherDir]) await rm(dir, { recursive: true, force: true });
});

const write = () =>
  writeContextMirror({
    type: "pattern",
    key: "test/published",
    content: "Published first.",
    description: "P",
  });

describe("publish, then reveal", () => {
  it("pushes the write and leaves the live vault clean at origin's tip", async () => {
    const result = await write();

    expect(result).toEqual({ ok: true });
    expect(await porcelain(vaultDir)).toBe("");
    expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(await git(remoteDir, ["rev-parse", "main"]));
    const onDisk = await readFile(path.join(vaultDir, "MEMORY", "pattern_published.md"), "utf8");
    expect(onDisk).toContain("Published first.");
  });

  it("leaves no scratch worktree behind", async () => {
    await write();
    const worktrees = await git(vaultDir, ["worktree", "list", "--porcelain"]);
    expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
  });

  it("never touches the live vault when the push fails", async () => {
    await git(vaultDir, ["remote", "set-url", "origin", path.join(remoteDir, "does-not-exist")]);
    const before = await git(vaultDir, ["rev-parse", "HEAD"]);

    const result = await write();

    expect(result.ok).toBe(false);
    expect(await porcelain(vaultDir)).toBe("");
    expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(before);
  });

  it("publishes on top of work another machine pushed meanwhile", async () => {
    await pushFromOtherMachine("MEMORY/other.md", "from elsewhere\n");

    const result = await write();

    expect(result).toEqual({ ok: true });
    const log = await git(remoteDir, ["log", "--format=%s", "main"]);
    expect(log).toContain("other: MEMORY/other.md");
    expect(log).toContain("via memory_remember");
    expect(await porcelain(vaultDir)).toBe("");
  });

  it("absorbs files Syncthing delivered ahead of git when revealing", async () => {
    // Untracked here, identical to origin: the new-memory race.
    await pushFromOtherMachine("MEMORY/pattern_synced.md", "synced early\n");
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(path.join(vaultDir, "MEMORY", "pattern_synced.md"), "synced early\n");
    // Tracked and dirty here, identical to origin: the changed-file race.
    await pushFromOtherMachine("MEMORY.md", "# Memory Index\n\nupdated elsewhere\n");
    await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n\nupdated elsewhere\n");

    const result = await write();

    expect(result).toEqual({ ok: true });
    expect(await porcelain(vaultDir)).toBe("");
    expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(await git(remoteDir, ["rev-parse", "main"]));
  });

  it("absorbs through the shared helper, run on the live vault against origin/main", async () => {
    const calls = path.join(remoteDir, "absorb-calls");
    const helper = path.join(otherDir, "logging-absorb.sh");
    await writeFile(helper, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${calls}'\n`, "utf8");
    await chmod(helper, 0o755);
    process.env.KB_ABSORB_LIB = helper;

    const result = await write();

    expect(result).toEqual({ ok: true });
    expect((await readFile(calls, "utf8")).trim()).toBe(`absorb ${vaultDir} origin/main`);
  });

  it("names a missing absorb helper when a synced file blocks the reveal", async () => {
    await pushFromOtherMachine("MEMORY/pattern_synced.md", "synced early\n");
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await writeFile(path.join(vaultDir, "MEMORY", "pattern_synced.md"), "synced early\n");
    const missing = path.join(otherDir, "no-such-helper.sh");
    process.env.KB_ABSORB_LIB = missing;

    const result = await write();

    expect(result.ok).toBe(true);
    expect(result.ok && result.revealWarning).toMatch(/block the live vault's fast-forward: MEMORY\/pattern_synced\.md/);
    expect(result.ok && result.revealWarning).toContain(`absorb helper not found at ${missing}`);
  });

  it("still reveals when the absorb helper is missing and nothing needs absorbing", async () => {
    process.env.KB_ABSORB_LIB = path.join(otherDir, "no-such-helper.sh");

    const result = await write();

    expect(result).toEqual({ ok: true });
    expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(await git(remoteDir, ["rev-parse", "main"]));
  });

  it("publishes but does not reveal over a differing local edit, and says so", async () => {
    await pushFromOtherMachine("MEMORY.md", "# Memory Index\n\nupstream\n");
    await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n\nhand edit\n");

    const result = await write();

    expect(result.ok).toBe(true);
    expect(result.ok && result.warning).toBeUndefined();
    expect(result.ok && result.revealWarning).toMatch(/published.*MEMORY\.md/s);
    expect(await readFile(path.join(vaultDir, "MEMORY.md"), "utf8")).toBe("# Memory Index\n\nhand edit\n");
    const pushed = await git(remoteDir, ["log", "--format=%s", "-1", "main"]);
    expect(pushed).toContain("via memory_remember");
  });
});
