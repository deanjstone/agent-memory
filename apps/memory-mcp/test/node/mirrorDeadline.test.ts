// memory-mcp#23: every phase of a mirror write is logged on stderr with its duration, and
// the whole write answers inside a deadline (the caller gives up at 120 s) instead of going
// silent when one phase hangs. Real git against a local bare origin, never ~/cairn.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchWithRetry, writeContextMirror } from "../../src/services/contextMirror.js";
import { setMirrorPhaseSink } from "../../src/services/mirrorPhases.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let remoteDir: string;
let prevVaultPath: string | undefined;
let lines: string[] = [];
let holder: ChildProcess | null = null;
setMirrorPhaseSink((line) => lines.push(line));

const git = async (cwd: string, args: string[]): Promise<string> => (await execFileAsync("git", args, { cwd })).stdout.trim();

beforeEach(async () => {
  lines = [];
  vaultDir = await mkdtemp(path.join(tmpdir(), "mdl-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "mdl-remote-"));
  await git(remoteDir, ["init", "--bare", "-q", "-b", "main"]);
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
  // The group, not just flock: its `sleep` child keeps the lock fd open and would hold up the next test.
  if (holder?.pid) process.kill(-holder.pid, "SIGKILL");
  holder = null;
  if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
  else process.env.CAIRN_VAULT_PATH = prevVaultPath;
  for (const dir of [vaultDir, remoteDir]) await rm(dir, { recursive: true, force: true });
});

const write = (opts: { deadlineSeconds?: number; lockWaitSeconds?: number } = {}) =>
  writeContextMirror({ type: "pattern", key: "test/deadline", content: "Body.", description: "D", ...opts });

const phaseNames = (): string[] => lines.map((line) => /phase=(\S+) start/.exec(line)?.[1]).filter((name): name is string => !!name);

describe("phase log of a mirror write", () => {
  it("names every phase of a clean write, in order, each with a duration", async () => {
    const result = await write();

    expect(result).toEqual({ ok: true });
    expect(phaseNames()).toEqual(
      expect.arrayContaining(["lock-wait", "fetch", "worktree", "stage", "commit", "gate", "push", "reveal", "cleanup"])
    );
    const order = ["lock-wait", "fetch", "worktree", "stage", "commit", "push", "reveal"].map((name) => phaseNames().indexOf(name));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const done = lines.filter((line) => / done ms=\d+ outcome=ok$/.test(line));
    expect(done.length).toBe(phaseNames().length);
  });
});

describe("a phase that hangs", () => {
  it("answers failed within the deadline when the push never completes, naming the push", async () => {
    // The remote accepts the connection and then never answers: what a push waiting on
    // credentials or a stalled network looks like to the caller.
    const hook = path.join(remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nsleep 60\n");
    await chmod(hook, 0o755);

    const started = Date.now();
    const result = await write({ deadlineSeconds: 3 });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
    expect(mirrorStatusOf(result)).toBe("failed");
    if (!result.ok) expect(result.error).toMatch(/push.*timed out|deadline/i);
    expect(lines.some((line) => /phase=push done ms=\d+ outcome=timed-out$/.test(line))).toBe(true);
    expect(await git(remoteDir, ["rev-list", "--count", "main"])).toBe("1");
  });

  it("answers failed within the deadline when the vault check never ends, naming the gate", async () => {
    await mkdir(path.join(vaultDir, "scripts"), { recursive: true });
    await writeFile(path.join(vaultDir, "scripts", "check.sh"), "#!/usr/bin/env bash\nsleep 60\n");
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "add check"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const started = Date.now();
    const result = await write({ deadlineSeconds: 3 });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
    expect(lines.some((line) => /phase=gate done ms=\d+ outcome=(timed-out|failed)$/.test(line))).toBe(true);
  });

  it("stops waiting for the vault lock early enough to leave time to write", async () => {
    // Another writer holds the kb git lock and does not let go.
    holder = spawn("flock", ["--exclusive", process.env.KB_GIT_LOCK as string, "sleep", "60"], { stdio: "ignore", detached: true });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const started = Date.now();
    const result = await write({ deadlineSeconds: 4 });
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/timed out after [\d.]+s waiting for the kb git lock/);
    // 65% of the deadline is the most the lock may take, so the rest is left for the write.
    expect(elapsed).toBeLessThan(4_000);
    expect(lines.some((line) => /phase=lock-wait done ms=\d+ outcome=failed$/.test(line))).toBe(true);
  });
});

// memory-mcp#21: a mirror that landed on origin/main was reported failed. The status is
// settled from the final state (the commit reachable from origin/main), never from the
// exit of the step that happened to be running when the write gave up.
describe("a write that landed but whose push step gave up", () => {
  it("reports written when the push timed out after the remote had taken the commit", async () => {
    // The ref is updated, then the hook holds the connection open past the deadline.
    const hook = path.join(remoteDir, "hooks", "post-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nsleep 60\n");
    await chmod(hook, 0o755);

    const result = await write({ deadlineSeconds: 3 });

    expect(await git(remoteDir, ["rev-list", "--count", "main"])).toBe("2");
    expect(result.ok).toBe(true);
    // The deadline is spent, so the live checkout is not brought up to date: that is its own status.
    expect(mirrorStatusOf(result)).toBe("published-not-revealed");
    if (result.ok) expect(result.gateNote).toMatch(/push.*timed out.*origin\/main already holds/i);
    expect(lines.some((line) => /phase=push done ms=\d+ outcome=timed-out$/.test(line))).toBe(true);
  });

  it("still reports failed, with the step and git's stderr, when origin refuses the commit", async () => {
    const hook = path.join(remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 'refused by the vault policy' >&2\nexit 1\n");
    await chmod(hook, 0o755);

    const result = await write();

    expect(mirrorStatusOf(result)).toBe("failed");
    if (!result.ok) {
      expect(result.error).toMatch(/push/);
      expect(result.error).toMatch(/refused by the vault policy/);
      expect(result.error).toMatch(/not on origin\/main/);
    }
    expect(await git(remoteDir, ["rev-list", "--count", "main"])).toBe("1");
  });
});

describe("parallel writes", () => {
  // memory-mcp#164: a writer that lands between another push's ref advertisement and its ref update
  // is refused by the server as "cannot lock ref", not as "non-fast-forward". Same lost race.
  it("replays onto the winner when origin moves while the push is being received", async () => {
    const other = await git(remoteDir, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit-tree", "main^{tree}", "-p", "main", "-m", "other writer"]);
    const hook = path.join(remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    // Moves main once, under the first push. The quarantine variable forbids ref updates from a hook.
    await writeFile(hook, `#!/bin/sh\n[ -e moved ] && exit 0\ntouch moved\nenv -u GIT_QUARANTINE_PATH git update-ref refs/heads/main ${other}\n`);
    await chmod(hook, 0o755);

    const result = await write();

    expect(mirrorStatusOf(result)).toBe("written");
    expect(await git(remoteDir, ["log", "--format=%s", "main"])).toBe("memory: pattern/test/deadline via memory_remember\nother writer\ninit");
  });

  // memory-mcp#164: the replay's fetch moves refs/remotes/origin/main and reads every worktree's HEAD,
  // both shared with the other writers, so it takes its turn on the vault lock like their fetches.
  it("waits for the vault lock before fetching the winner of a lost push race", async () => {
    const other = await git(remoteDir, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit-tree", "main^{tree}", "-p", "main", "-m", "other writer"]);
    const hook = path.join(remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    // Another writer wins the push and still holds the vault lock, for 2s more, when this one is refused.
    const lock = process.env.KB_GIT_LOCK as string;
    await writeFile(
      hook,
      `#!/bin/sh\n[ -e moved ] && exit 0\ntouch moved\nenv -u GIT_QUARANTINE_PATH git update-ref refs/heads/main ${other}\n` +
        `flock -x '${lock}' sh -c 'touch held; sleep 2; touch released' >/dev/null 2>&1 &\nwhile [ ! -e held ]; do sleep 0.05; done\n`
    );
    await chmod(hook, 0o755);
    let releasedBeforeRefetchDone: boolean | undefined;
    setMirrorPhaseSink((line) => {
      lines.push(line);
      if (line.includes("phase=refetch done")) releasedBeforeRefetchDone = existsSync(path.join(remoteDir, "released"));
    });

    const result = await write().finally(() => setMirrorPhaseSink((line) => lines.push(line)));

    expect(mirrorStatusOf(result)).toBe("written");
    expect(releasedBeforeRefetchDone).toBe(true);
  });

  // memory-mcp#164: another writer's push updates the local origin/main too, without the lock, so a fetch
  // can lose the compare-and-swap on it. It is already newer, so the fetch is run again at once.
  it("runs a fetch again, without waiting, when origin/main moved under it", async () => {
    const waited: number[] = [];
    let runs = 0;
    const refused = Object.assign(new Error("git fetch failed (1)"), {
      stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at f04628a5 but expected 63951e8b",
    });

    await fetchWithRetry(async () => { if ((runs += 1) === 1) throw refused; }, { sleep: async (ms) => { waited.push(ms); } });

    expect(runs).toBe(2);
    expect(waited).toEqual([0]);
  });

  it("all report written and all land on origin/main", async () => {
    const keys = ["a", "b", "c", "d"];
    const results = await Promise.all(
      keys.map((key) => writeContextMirror({ type: "pattern", key: `test/parallel-${key}`, content: `Body ${key}.`, description: "D" }))
    );

    expect(results.map((result) => mirrorStatusOf(result))).toEqual(keys.map(() => "written"));
    const onOrigin = await git(remoteDir, ["ls-tree", "-r", "--name-only", "main"]);
    for (const key of keys) expect(onOrigin).toContain(`parallel_${key}.md`);
  });
});
