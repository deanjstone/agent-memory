// Stdio-only: spawns flock(1) and touches the local filesystem.
// Never import this from src/worker.ts — CF Workers has neither.
//
// The kb git lock (deanjstone/context#209). One lockfile per machine,
// ${KB_GIT_LOCK:-~/.argus/kb-git.lock}, taken with flock(2) by every
// process that runs git against ~/cairn: kb-sync.sh, kb-auto-commit.sh
// and kb-auto-pull.sh in argus-config, the homelab filing-agent,
// consolidation and publish runners, and — through this module — memory-mcp's
// mirror writes and the store→files reconciler.
//
// It replaces the create-exclusive `.mcp-memory-write.lock` this server used to
// take inside the vault. That lock excluded only other memory-mcp processes, so
// the shell writers could run git in the same checkout mid-publish, and its
// 30s staleness rule would break a lock whose holder was merely slow.
//
// Node has no flock(2) binding, and the lock has to interoperate with the
// flock(1) holders above, so a different mechanism (mkdir or O_EXCL locks, as
// proper-lockfile uses) would not exclude them. Instead this opens the lockfile
// itself and hands that descriptor to a `flock` child as fd 3. flock(2) locks
// belong to the open file description, not the process, so once the child
// exits 0 the lock stays held by the description this process still has open.
// Closing it releases the lock — and so does this process dying for any reason,
// which is why there is no staleness rule to get wrong.
//
// Node opens files close-on-exec, so the git children run inside the critical
// section never inherit the descriptor and cannot outlive their parent holding
// the lock.
import { spawn } from "node:child_process";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// flock(1)'s exit status on a --wait timeout, set explicitly so a timeout is
// told apart from every other failure.
const CONFLICT_EXIT_CODE = 75;

export function vaultLockPath(): string {
  return process.env.KB_GIT_LOCK ?? path.join(os.homedir(), ".argus", "kb-git.lock");
}

export interface VaultLockOptions {
  // How long to wait for another holder before failing. Fractional seconds are
  // fine; flock(1) accepts them.
  waitSeconds: number;
  // Called once the lock is held, before `fn` runs. Lets the caller log how long it waited.
  onAcquire?: () => void;
  // Names this holder in the record written beside the lockfile, so a writer
  // that times out can say who it was waiting on.
  holder?: string;
}

// The record of the memory-mcp writer holding the lock, beside the lockfile.
// Written and removed only while the lock is held, so the shell writers, which
// never write it, leave it stale: a timeout names it as the last recorded holder.
interface HolderRecord {
  holder: string;
  pid: number;
  since: string;
}

function holderRecordPath(lockFile: string): string {
  return `${lockFile}.holder`;
}

async function readHolderRecord(lockFile: string): Promise<HolderRecord | null> {
  const raw = await readFile(holderRecordPath(lockFile), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  return parsed as HolderRecord;
}

async function describeLastHolder(lockFile: string): Promise<string> {
  const record = await readHolderRecord(lockFile).catch(() => null);
  if (!record) return "";
  return ` (last recorded holder: "${record.holder}", pid ${record.pid}, since ${record.since})`;
}

// Linux clock ticks per second for /proc/<pid>/stat start times. The kernel
// default on every Linux host this runs on; a different value only skews the age.
const CLOCK_TICKS_PER_SECOND = 100;

// Finds the process the kernel says holds the lockfile right now, from
// /proc/locks (device:inode match), then names it with its command and how long
// it has been running. Covers holders that never wrote a holder record, such as
// the shell writers. Returns "" when nothing matches or /proc is unavailable.
async function describeLockHolderProcess(lockFile: string): Promise<string> {
  const lockStat = await stat(lockFile, { bigint: true }).catch(() => null);
  if (!lockStat) return "";
  const major = Number((lockStat.dev >> 8n) & 0xfffn);
  const minor = Number(lockStat.dev & 0xffn);
  const locks = await readFile("/proc/locks", "utf8").catch(() => "");
  for (const line of locks.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const devIno = fields[5]?.split(":");
    if (!devIno || devIno.length !== 3 || fields[1] !== "FLOCK") continue;
    const [majorHex, minorHex, inodeText] = devIno;
    const sameFile =
      parseInt(majorHex, 16) === major &&
      parseInt(minorHex, 16) === minor &&
      inodeText === lockStat.ino.toString();
    if (!sameFile) continue;
    const pid = Number(fields[4]);
    return ` — held by pid ${pid} (${await describeProcess(pid)})`;
  }
  return "";
}

async function describeProcess(pid: number): Promise<string> {
  const command = (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "unknown")).trim();
  const statText = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  const afterName = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
  // starttime is field 22 of /proc/<pid>/stat; afterName[0] is field 3.
  const startTicks = Number(afterName[19]);
  const uptimeSeconds = Number((await readFile("/proc/uptime", "utf8").catch(() => "0")).split(" ")[0]);
  if (!Number.isFinite(startTicks) || startTicks === 0) return `${command}, running for an unknown time`;
  const ageSeconds = Math.max(0, Math.round(uptimeSeconds - startTicks / CLOCK_TICKS_PER_SECOND));
  return `${command}, running ${ageSeconds}s`;
}

async function acquire(fd: number, lockFile: string, waitSeconds: number): Promise<void> {
  const child = spawn(
    "flock",
    ["--exclusive", "--wait", String(waitSeconds), "--conflict-exit-code", String(CONFLICT_EXIT_CODE), "3"],
    { stdio: ["ignore", "ignore", "pipe", fd] }
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  const outcome = await new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
    child.once("error", (error: NodeJS.ErrnoException) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });

  if (outcome.error?.code === "ENOENT") {
    throw new Error(
      `cannot take the kb git lock ${lockFile}: flock(1) is not on PATH (util-linux). ` +
        `Refusing to write the vault unlocked.`
    );
  }
  if (outcome.error) {
    throw new Error(`cannot take the kb git lock ${lockFile}: ${outcome.error.message}`);
  }
  if (outcome.code === CONFLICT_EXIT_CODE) {
    const lastHolder = await describeLastHolder(lockFile);
    const liveHolder = await describeLockHolderProcess(lockFile);
    throw new Error(
      `timed out after ${waitSeconds}s waiting for the kb git lock ${lockFile}${liveHolder}${lastHolder} — another ` +
        `writer (kb-sync, the reconciler, a homelab runner or a manual \`flock\`) is holding it. ` +
        `Nothing was written; retry once it is released.`
    );
  }
  if (outcome.code !== 0) {
    throw new Error(
      `cannot take the kb git lock ${lockFile}: flock exited ${outcome.code}${stderr ? ` — ${stderr.trim()}` : ""}`
    );
  }
}

// Runs `fn` holding the kb git lock exclusively, and releases it however
// `fn` ends. Not re-entrant: a nested call opens a second description, which
// flock(2) treats as a separate holder, and would wait on itself.
export async function withVaultLock<T>(fn: () => Promise<T>, opts: VaultLockOptions): Promise<T> {
  const lockFile = vaultLockPath();
  await mkdir(path.dirname(lockFile), { recursive: true });
  // "a", not "w": the shell writers open with `>` and truncate, which is
  // harmless on an empty file, but there is no reason to rewrite it here.
  const handle = await open(lockFile, "a");
  try {
    await acquire(handle.fd, lockFile, opts.waitSeconds);
    const record: HolderRecord = {
      holder: opts.holder ?? "unlabelled",
      pid: process.pid,
      since: new Date().toISOString(),
    };
    await writeFile(holderRecordPath(lockFile), JSON.stringify(record));
    opts.onAcquire?.();
    try {
      return await fn();
    } finally {
      // Still holding the lock here, so no other writer can see a record for a lock it does not hold.
      await rm(holderRecordPath(lockFile), { force: true });
    }
  } finally {
    await handle.close();
  }
}
