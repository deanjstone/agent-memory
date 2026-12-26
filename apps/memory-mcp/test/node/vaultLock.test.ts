// The kb git lock (deanjstone/context#209). memory-mcp's mirror writes and
// the store→files reconciler take the SAME flock(2) lock as the shell writers
// in argus-config (kb-sync.sh, filing-agent-run.sh, …):
// ${KB_GIT_LOCK:-~/.argus/kb-git.lock}. These tests hold that lock with a
// real `flock(1)` process — the exact mechanism those scripts use — and assert
// the Node side is excluded by it, and excludes it in turn.
//
// Real git against a local bare origin, and a temp lockfile — never ~/cairn,
// never the live ~/.argus/kb-git.lock.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vaultLockPath, withVaultLock } from "../../src/services/vaultLock.js";
import { deleteContextMirror, writeContextMirror } from "../../src/services/contextMirror.js";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import type { Memory, MemoryType, TombstonedMemory } from "../../src/types.js";

const execFileAsync = promisify(execFile);

let scratch: string;
let lockFile: string;
let prevLock: string | undefined;
const holders: ChildProcess[] = [];

// Holds the lock from a separate process exactly as the shell writers do, and
// resolves only once flock(1) has actually acquired it.
// Its own process group, so cleanup can kill the holder and its sleep together.
//
// The holder writes `releaseMarker` after its sleep and before it exits, so the
// file appears only while the lock is still held. A test that runs under the
// lock checks the marker instead of comparing wall-clock times: Date.now() and
// the holder's `date` can disagree when the clock steps (memory-mcp#4).
async function holdLock(seconds: number): Promise<{ releaseMarker: string }> {
  await mkdir(path.dirname(lockFile), { recursive: true });
  const releaseMarker = path.join(scratch, `holder-released-${holders.length}`);
  const child = spawn(
    "flock",
    ["--exclusive", lockFile, "sh", "-c", `echo held; sleep ${seconds}; echo released > "${releaseMarker}"`],
    { stdio: ["ignore", "pipe", "inherit"], detached: true }
  );
  holders.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding("utf8").once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  return { releaseMarker };
}

// Non-blocking probe from another process: true when the lock is free.
async function lockIsFree(): Promise<boolean> {
  return execFileAsync("flock", ["--nonblock", lockFile, "true"]).then(
    () => true,
    () => false
  );
}

beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "vault-lock-"));
  lockFile = path.join(scratch, "argus", "kb-git.lock");
  prevLock = process.env.KB_GIT_LOCK;
  process.env.KB_GIT_LOCK = lockFile;
});

afterEach(async () => {
  for (const child of holders.splice(0)) {
    if (child.exitCode === null && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
  }
  if (prevLock === undefined) delete process.env.KB_GIT_LOCK;
  else process.env.KB_GIT_LOCK = prevLock;
  await rm(scratch, { recursive: true, force: true });
});

describe("vaultLockPath", () => {
  it("defaults to ~/.argus/kb-git.lock, the path the shell writers use", () => {
    delete process.env.KB_GIT_LOCK;
    expect(vaultLockPath()).toBe(path.join(process.env.HOME ?? "", ".argus", "kb-git.lock"));
  });

  it("honours KB_GIT_LOCK, as the shell writers do", () => {
    expect(vaultLockPath()).toBe(lockFile);
  });

  it("ignores the old VAULT_GIT_LOCK name", () => {
    delete process.env.KB_GIT_LOCK;
    process.env.VAULT_GIT_LOCK = lockFile;
    try {
      expect(vaultLockPath()).toBe(path.join(process.env.HOME ?? "", ".argus", "kb-git.lock"));
    } finally {
      delete process.env.VAULT_GIT_LOCK;
      process.env.KB_GIT_LOCK = lockFile;
    }
  });
});

describe("withVaultLock", () => {
  it("holds a lock a flock(1) process cannot take while the critical section runs", async () => {
    const seen = await withVaultLock(async () => lockIsFree(), { waitSeconds: 1 });
    expect(seen).toBe(false);
    expect(await lockIsFree()).toBe(true);
  });

  it("releases the lock when the critical section throws", async () => {
    await expect(
      withVaultLock(
        async () => {
          throw new Error("boom");
        },
        { waitSeconds: 1 }
      )
    ).rejects.toThrow("boom");
    expect(await lockIsFree()).toBe(true);
  });

  it("waits for a flock(1) holder to release, then runs", async () => {
    const { releaseMarker } = await holdLock(1);
    const releasedBeforeRun = await withVaultLock(async () => existsSync(releaseMarker), { waitSeconds: 10 });
    expect(releasedBeforeRun).toBe(true);
  });

  it("times out with an error naming the lockfile when the holder does not release", async () => {
    await holdLock(30);
    let ran = false;
    await expect(
      withVaultLock(
        async () => {
          ran = true;
        },
        { waitSeconds: 1 }
      )
    ).rejects.toThrow(`timed out after 1s waiting for the kb git lock ${lockFile}`);
    // No elapsed-ms assertion: Date.now() is wall-clock and can step (NTP, WSL2
    // clock sync), which read 427ms for a 1s wait (memory-mcp#4). flock(1) does
    // the timing and only exits 75 once its timer fires, so the error is the
    // evidence of the timeout. What is left to prove is the lock state: the
    // holder still has it and the critical section never ran.
    expect(ran).toBe(false);
    expect(await lockIsFree()).toBe(false);
  });

  it("names the holder last recorded under the lock when a wait times out", async () => {
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const owner = withVaultLock(() => held, { waitSeconds: 1, holder: "reconcile", onAcquire: markAcquired });
    await acquired;
    await expect(withVaultLock(async () => undefined, { waitSeconds: 1 })).rejects.toThrow(
      new RegExp(`last recorded holder: "reconcile", pid ${process.pid}, since \\d{4}-\\d{2}-\\d{2}T`)
    );
    release();
    await owner;
  });

  it("names the process holding the lock when a wait times out, even one that never wrote a record", async () => {
    // A flock(1) holder, like kb-sync.sh: it writes no holder record, so only the kernel knows who has it.
    await holdLock(30);
    await expect(withVaultLock(async () => undefined, { waitSeconds: 1 })).rejects.toThrow(
      /held by pid \d+ \(\S+, running \d+s\)/
    );
  });

  it("removes its holder record when the critical section ends", async () => {
    await withVaultLock(async () => undefined, { waitSeconds: 1, holder: "mirror write" });
    expect(existsSync(`${lockFile}.holder`)).toBe(false);
  });

  it("serialises two callers in the same process", async () => {
    const events: string[] = [];
    const section = (name: string) => async () => {
      events.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, 200));
      events.push(`${name}:end`);
    };
    await Promise.all([
      withVaultLock(section("a"), { waitSeconds: 5 }),
      withVaultLock(section("b"), { waitSeconds: 5 }),
    ]);
    // Whichever went first, the other never started inside it.
    expect([
      ["a:start", "a:end", "b:start", "b:end"],
      ["b:start", "b:end", "a:start", "a:end"],
    ]).toContainEqual(events);
  });

  it("makes a shell writer using `exec {fd}>lock; flock --wait` wait for it", async () => {
    // The exact idiom kb-sync.sh and the homelab runners use. The shell reports
    // whether the marker exists once it has the lock: it can only get the lock
    // after the critical section has written the marker and returned.
    const releaseMarker = path.join(scratch, "shell-writer-released");
    const script = `exec {fd}>"${lockFile}"; flock --wait 10 "$fd" && if [ -e "${releaseMarker}" ]; then echo after-release; else echo early; fi`;
    let shell: Promise<{ stdout: string }> | undefined;
    await withVaultLock(
      async () => {
        shell = execFileAsync("bash", ["-c", script]);
        await new Promise((r) => setTimeout(r, 500));
        await writeFile(releaseMarker, "released");
      },
      { waitSeconds: 1 }
    );
    const { stdout } = await shell!;
    expect(stdout.trim()).toBe("after-release");
  });
});

// ---------------------------------------------------------------------------
// The writers themselves: the mirror write and the reconciler must not touch
// the vault while another process holds the lock.
// ---------------------------------------------------------------------------

describe("vault writers honour the lock", () => {
  let vaultDir: string;
  let remoteDir: string;
  let prevVaultPath: string | undefined;
  let prevStateFile: string | undefined;
  let prevHeartbeat: string | undefined;

  async function git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, { cwd });
    return stdout.trim();
  }

  beforeEach(async () => {
    vaultDir = path.join(scratch, "vault");
    remoteDir = path.join(scratch, "remote");
    await execFileAsync("mkdir", ["-p", vaultDir, remoteDir]);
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
    prevStateFile = process.env.CAIRN_RECONCILE_STATE_FILE;
    prevHeartbeat = process.env.CAIRN_RECONCILE_HEARTBEAT_FILE;
    process.env.CAIRN_VAULT_PATH = vaultDir;
    process.env.CAIRN_RECONCILE_STATE_FILE = path.join(scratch, "state.json");
    process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = path.join(scratch, "heartbeat.json");
  });

  afterEach(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore("CAIRN_VAULT_PATH", prevVaultPath);
    restore("CAIRN_RECONCILE_STATE_FILE", prevStateFile);
    restore("CAIRN_RECONCILE_HEARTBEAT_FILE", prevHeartbeat);
  });

  it("memory_remember's mirror write waits on a flock(1) holder, then fails loudly naming the lockfile", async () => {
    const originBefore = await git(remoteDir, ["rev-parse", "main"]);
    await holdLock(30);

    const result = await writeContextMirror({
      type: "pattern",
      key: "test/locked-out",
      content: "Must not land while the lock is held.",
      lockWaitSeconds: 1,
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(`timed out after 1s waiting for the kb git lock ${lockFile}`);
    // Lock state, not elapsed wall-clock ms (see the withVaultLock timeout test).
    expect(await lockIsFree()).toBe(false);
    // Nothing reached origin, the live vault, or a scratch worktree.
    expect(await git(remoteDir, ["rev-parse", "main"])).toBe(originBefore);
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
    expect(await git(vaultDir, ["worktree", "list", "--porcelain"])).not.toContain("context-publish-");
  });

  it("memory_remember's mirror write proceeds once the holder releases", async () => {
    const { releaseMarker } = await holdLock(1);
    const result = await writeContextMirror({
      type: "pattern",
      key: "test/after-release",
      content: "Lands once the lock is free.",
      lockWaitSeconds: 10,
    });
    expect(result).toEqual({ ok: true });
    expect(existsSync(releaseMarker)).toBe(true);
    expect(await git(remoteDir, ["log", "-1", "--format=%s", "main"])).toBe(
      "memory: pattern/test/after-release via memory_remember"
    );
  });

  // The vault's check (about 20s) now runs inside the lock, so a second writer has to outwait it
  // (memory-mcp#5): 90s covers one write holding it through a check, a repair and a re-check.
  it("defaults memory_remember's wait to 90s", async () => {
    const { MIRROR_LOCK_WAIT_SECONDS } = await import("../../src/constants.js");
    expect(MIRROR_LOCK_WAIT_SECONDS).toBe(90);
  });

  it("memory_forget's mirror delete fails loudly while the lock is held", async () => {
    await writeContextMirror({ type: "pattern", key: "test/forget-me", content: "Here." });
    const pages = await readdir(path.join(vaultDir, "MEMORY"));
    expect(pages).toContain("pattern_forget_me.md");

    await holdLock(30);
    const result = await deleteContextMirror({ type: "pattern", key: "test/forget-me", lockWaitSeconds: 1 });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(lockFile);
    expect(await readdir(path.join(vaultDir, "MEMORY"))).toContain("pattern_forget_me.md");
  });

  it("the reconciler waits on a flock(1) holder and reports the timeout", async () => {
    const store = {
      rows: [
        {
          id: "1",
          key: "worker/locked",
          content: "From the Worker.",
          tags: [] as string[],
          type: "pattern" as MemoryType,
          created_at: "2026-08-27T00:00:00.000Z",
          updated_at: "2026-08-27T00:00:00.000Z",
          content_hash: null,
          applies_to: null,
        } satisfies Memory,
      ],
      async getAllMemories() {
        return this.rows.map((r) => ({ ...r, tags: [...r.tags] }));
      },
      async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]) {
        const row = this.rows.find((memory) => memory.key === key);
        if (!row || row.updated_at !== expectedUpdatedAt) return null;
        row.tags = [...tags];
        return { ...row, tags: [...row.tags] };
      },
      async getTombstonedMemories(): Promise<TombstonedMemory[]> {
        return [];
      },
      async upsertMemory(key: string, content: string, tags: string[]) {
        const row = this.rows.find((r) => r.key === key)!;
        row.tags = [...tags];
        return { ...row, content };
      },
    };
    const originBefore = await git(remoteDir, ["rev-parse", "main"]);
    await holdLock(30);

    const result = await reconcileContextMirror({ service: store, lockWaitSeconds: 1 });

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(`waiting for the kb git lock ${lockFile}`);
    expect(await git(remoteDir, ["rev-parse", "main"])).toBe(originBefore);
  });

  it("defaults the reconciler's wait to 300s, matching the shell writers", async () => {
    const { RECONCILE_LOCK_WAIT_SECONDS } = await import("../../src/constants.js");
    expect(RECONCILE_LOCK_WAIT_SECONDS).toBe(300);
  });

  // memory-mcp#148. A memory_remember once waited its whole 55s lock share behind a
  // reconciler batch and timed out, so the memory reached the store and never the
  // vault. The batch holds the live vault's lock only for the two short git steps
  // that touch it — the fetch and worktree entry, then the reveal — and does its
  // own writing in a scratch worktree no other writer can see. The store read below
  // sits between those two windows, so "the batch is running" is a fact here, not a
  // guess about timing.
  it("lets a mirror write through while a reconcile batch is mid-run", async () => {
    let releaseBatch!: () => void;
    const batchHeld = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    let markBatchRunning!: () => void;
    const batchRunning = new Promise<void>((resolve) => {
      markBatchRunning = resolve;
    });

    const store = {
      rows: ["alpha", "beta", "gamma"].map(
        (slug, index) =>
          ({
            id: String(index + 1),
            key: `worker/batch-${slug}`,
            content: `Batch body ${slug}.`,
            tags: [] as string[],
            type: "pattern" as MemoryType,
            created_at: "2026-11-01T00:00:00.000Z",
            updated_at: "2026-11-01T00:00:00.000Z",
            content_hash: null,
            applies_to: null,
          }) satisfies Memory
      ),
      async getAllMemories() {
        markBatchRunning();
        await batchHeld;
        return this.rows.map((r) => ({ ...r, tags: [...r.tags] }));
      },
      async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]) {
        const row = this.rows.find((memory) => memory.key === key);
        if (!row || row.updated_at !== expectedUpdatedAt) return null;
        row.tags = [...tags];
        return { ...row, tags: [...row.tags] };
      },
      async getTombstonedMemories(): Promise<TombstonedMemory[]> {
        return [];
      },
      async upsertMemory(key: string, content: string, tags: string[]) {
        const row = this.rows.find((r) => r.key === key)!;
        row.tags = [...tags];
        return { ...row, content };
      },
    };

    const batch = reconcileContextMirror({ service: store, lockWaitSeconds: 10 });
    await batchRunning;
    try {
      // The batch is in flight and the live vault's lock is free for another writer.
      expect(await lockIsFree()).toBe(true);

      const written = await writeContextMirror({
        type: "pattern",
        key: "test/during-batch",
        content: "Lands while the batch is mid-run.",
        lockWaitSeconds: 10,
      });
      expect(written).toEqual({ ok: true });
      expect(await git(remoteDir, ["log", "-1", "--format=%s", "main"])).toBe(
        "memory: pattern/test/during-batch via memory_remember"
      );
    } finally {
      releaseBatch();
    }

    const result = await batch;
    expect(result.ok).toBe(true);
    expect(result.ok ? result.written : -1).toBe(3);
    const onOrigin = (await git(remoteDir, ["ls-tree", "-r", "--name-only", "main"])).split("\n");
    expect(onOrigin).toEqual(
      expect.arrayContaining(["MEMORY/pattern_during_batch.md", "MEMORY/pattern_batch_alpha.md"])
    );
  });
});
