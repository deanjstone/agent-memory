import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { PlannedFile } from "./plan";
import { DEFAULT_GITLEAKS_CONFIG, gitleaksScanner, screenPosts, type HeldPost, type LeakScanner } from "./screen";

const execFileAsync = promisify(execFile);

/**
 * Publish-then-reveal, the vault's write path for automated writers
 * (MEMORY/decision_vault_git_sync_race, argus#434/#441).
 *
 * Syncthing copies the live tree between machines within seconds and git only on
 * fetch, so a file written into the live tree before it is on origin ships bytes
 * that may never be published and breaks every other machine's fast-forward. So:
 * write in a scratch worktree off origin/main, push `main` from there, and only
 * then fast-forward the live vault. All of it runs under the machine-wide vault
 * git lock (~/.argus/kb-git.lock, flock(2)).
 *
 * This is deliberately not branch + PR: the files land in `00.INBOX/`, which the
 * `inbox-not-empty` lint blocks a PR from leaving behind, and `vault-maintain`
 * reads the inbox from origin/main (it only reports files that are in the live
 * tree and not in git). Same path as memory-mcp's `memory_remember`.
 */

const CONFLICT_EXIT_CODE = 75;
const DEFAULT_LOCK_WAIT_SECONDS = 300;
const CHECK_SCRIPT = "scripts/check.sh";
const DEFAULT_CHECK_TIMEOUT_MS = 15 * 60 * 1000;
const CHECK_TAIL_LINES = 25;

/**
 * Gate before push (argus-config#1020, context#417): a repo that is pushed to `main` with no PR
 * runs its own local check (`scripts/check.sh`, the same steps CI runs) on the exact commit it is
 * about to push, and does not push when the check fails. The failure is the visible signal: it
 * propagates to the CLI (exit 1, "Ingest failed" in the journal, a failed systemd unit). Nothing
 * is held on disk; the bookmarks are still unpublished, so the next run offers them again.
 */
export class CheckFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckFailedError";
  }
}

function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

async function runCheck(scratch: string, timeoutMs: number): Promise<void> {
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; error?: Error }>((resolve) => {
    const child = spawn("bash", [CHECK_SCRIPT], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    const collect = (chunk: string) => {
      output = (output + chunk).slice(-64 * 1024);
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // detached: the check runs in its own process group, so kill the group, not just bash.
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, output, error });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output: timedOut ? `${output}\ntimed out after ${timeoutMs}ms` : output });
    });
  });
  if (outcome.code === 0) return;
  const reason = outcome.error
    ? `could not run: ${outcome.error.message}`
    : outcome.output.endsWith(`timed out after ${timeoutMs}ms`)
      ? `timed out after ${timeoutMs}ms`
      : `exit ${outcome.code ?? outcome.signal}`;
  throw new CheckFailedError(
    `the vault's local check failed on the ingest commit (${reason}); nothing was published:\n${tail(outcome.output, CHECK_TAIL_LINES)}`
  );
}

export function vaultLockPath(): string {
  return process.env.KB_GIT_LOCK ?? path.join(os.homedir(), ".argus", "kb-git.lock");
}

async function acquireLock(fd: number, lockFile: string, waitSeconds: number): Promise<void> {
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
    throw new Error(`cannot take the vault git lock ${lockFile}: flock(1) is not on PATH. Refusing to write the vault unlocked.`);
  }
  if (outcome.error) throw new Error(`cannot take the vault git lock ${lockFile}: ${outcome.error.message}`);
  if (outcome.code === CONFLICT_EXIT_CODE) {
    throw new Error(`timed out after ${waitSeconds}s waiting for the vault git lock ${lockFile}. Nothing was written; retry once it is released.`);
  }
  if (outcome.code !== 0) {
    throw new Error(`cannot take the vault git lock ${lockFile}: flock exited ${outcome.code}${stderr ? ` (${stderr.trim()})` : ""}`);
  }
}

// flock(2) belongs to the open file description: the `flock` child exits 0 and the
// lock stays held by the descriptor this process keeps open. Closing it, or this
// process dying, releases it.
async function withVaultLock<T>(waitSeconds: number, fn: () => Promise<T>): Promise<T> {
  const lockFile = vaultLockPath();
  await mkdir(path.dirname(lockFile), { recursive: true });
  const handle = await open(lockFile, "a");
  try {
    await acquireLock(handle.fd, lockFile, waitSeconds);
    return await fn();
  } finally {
    await handle.close();
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

function gitErrorText(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  return (stderr && stderr.trim()) || (error instanceof Error ? error.message : String(error));
}

async function isAncestor(vault: string, ancestor: string, descendant: string): Promise<boolean> {
  return git(vault, ["merge-base", "--is-ancestor", ancestor, descendant]).then(
    () => true,
    () => false
  );
}

async function pathExists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false
  );
}

async function writeFiles(root: string, files: PlannedFile[]): Promise<void> {
  const resolvedRoot = path.resolve(root);
  for (const file of files) {
    const target = path.resolve(resolvedRoot, file.path);
    if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`${file.path} is outside the vault`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.data);
  }
}

interface CommitOutcome {
  committed: boolean;
  checkSkipped?: string;
}

// After a failed check: does the commit's parent (what the push would land on) pass it? That tells
// "this ingest broke the vault" from "origin/main was already red", which holds every ingest until
// someone fixes main.
async function baselineVerdict(scratch: string, timeoutMs: number): Promise<string> {
  const baseline = await mkdtemp(path.join(os.tmpdir(), "x-ingest-base-"));
  try {
    await git(scratch, ["worktree", "add", "-q", "--detach", baseline, "HEAD~1"]);
    if (!(await pathExists(path.join(baseline, CHECK_SCRIPT)))) return "baseline: the commit's parent has no scripts/check.sh";
    await runCheck(baseline, timeoutMs);
    return "baseline: the check passes without the ingest files, so this ingest's files broke it";
  } catch (error) {
    return error instanceof CheckFailedError
      ? "baseline: the check also fails on origin/main without the ingest files; main is already red, fix it first"
      : `baseline: could not be determined: ${gitErrorText(error)}`;
  } finally {
    await git(scratch, ["worktree", "remove", "--force", baseline]).catch(() => undefined);
    await rm(baseline, { recursive: true, force: true });
  }
}

async function commitAndPush(scratch: string, message: string, checkTimeoutMs: number): Promise<CommitOutcome> {
  await git(scratch, ["add", "-A"]);
  const staged = await git(scratch, ["diff", "--cached", "--name-only"]);
  if (staged.trim() === "") return { committed: false };
  await git(scratch, ["commit", "-q", "-m", message]);

  // Runs on the commit about to be pushed, and again after a rebase: the replayed commit is a
  // different tree from the one the first run passed.
  let checkSkipped: string | undefined;
  const gate = async (): Promise<void> => {
    if (await pathExists(path.join(scratch, CHECK_SCRIPT))) {
      checkSkipped = undefined;
      try {
        await runCheck(scratch, checkTimeoutMs);
      } catch (error) {
        if (!(error instanceof CheckFailedError)) throw error;
        throw new CheckFailedError(`${error.message}\n${await baselineVerdict(scratch, checkTimeoutMs)}`);
      }
    } else {
      checkSkipped = `${CHECK_SCRIPT} not found in the vault; pushed without a local check`;
    }
  };

  await gate();
  try {
    await git(scratch, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    return { committed: true, checkSkipped };
  } catch {
    // Most likely another writer pushed first; replay onto theirs and retry once.
  }
  try {
    await git(scratch, ["fetch", "-q", "origin", "main"]);
    await git(scratch, ["rebase", "-q", "origin/main"]);
  } catch (error) {
    await git(scratch, ["rebase", "--abort"]).catch(() => undefined);
    throw new Error(`could not rebase the ingest commit onto origin/main; nothing was published: ${gitErrorText(error)}`);
  }
  await gate();
  try {
    await git(scratch, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  } catch (error) {
    throw new Error(`could not push the ingest commit; nothing was published: ${gitErrorText(error)}`);
  }
  return { committed: true, checkSkipped };
}

// Bring the live vault up to origin/main. A reveal that cannot happen is a warning,
// not an error: the write is on origin and the next vault sync brings the vault up.
async function revealLiveVault(vault: string): Promise<string | undefined> {
  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    const gitPath = (await git(vault, ["rev-parse", "--git-path", marker])).trim();
    if (await pathExists(path.resolve(vault, gitPath))) {
      return `published to origin/main, but the live vault is mid-${marker} and was not updated`;
    }
  }
  const branch = (await git(vault, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (branch !== "main") {
    return `published to origin/main, but the live vault is on branch "${branch}" and was not updated`;
  }
  if (!(await isAncestor(vault, "HEAD", "origin/main"))) {
    if (await isAncestor(vault, "origin/main", "HEAD")) return undefined;
    return "published to origin/main, but the live vault has diverged from it and was not updated";
  }

  // Syncthing may have delivered the same files already; stage identical ones so
  // the fast-forward is not refused over them. A differing file still blocks.
  const incoming = (await git(vault, ["diff", "--name-only", "-z", "HEAD", "origin/main"])).split("\0").filter(Boolean);
  for (const rel of incoming) {
    if (!(await pathExists(path.join(vault, rel)))) continue;
    const local = (await git(vault, ["hash-object", "--", rel])).trim();
    const upstream = (await git(vault, ["rev-parse", "--quiet", "--verify", `origin/main:${rel}`]).catch(() => "")).trim();
    if (local === upstream) await git(vault, ["add", "--", rel]);
  }
  try {
    await git(vault, ["merge", "--ff-only", "-q", "origin/main"]);
    return undefined;
  } catch (error) {
    const text = gitErrorText(error);
    const blocking = text.split("\n").filter((line) => line.startsWith("\t")).map((line) => line.trim());
    return blocking.length > 0
      ? `published to origin/main, but local files block the live vault's fast-forward: ${blocking.join(", ")}`
      : `published to origin/main, but the live vault could not fast-forward: ${text}`;
  }
}

export interface PublishResult {
  committed: boolean;
  revealWarning?: string;
  /** Set when the vault has no scripts/check.sh, so the push went out ungated. */
  checkSkipped?: string;
  /** Posts whose files the secret scan refused. They are not published; the rest are. */
  held?: HeldPost[];
}

export async function publishToVault(
  vault: string,
  files: PlannedFile[],
  options: { message: string; lockWaitSeconds?: number; checkTimeoutMs?: number; screen?: LeakScanner; gitleaksConfig?: string }
): Promise<PublishResult> {
  // Refuse a bad path before taking the lock or touching git.
  const resolvedVault = path.resolve(vault);
  for (const file of files) {
    const target = path.resolve(resolvedVault, file.path);
    if (!target.startsWith(`${resolvedVault}${path.sep}`)) throw new Error(`${file.path} is outside the vault`);
  }

  return withVaultLock(options.lockWaitSeconds ?? DEFAULT_LOCK_WAIT_SECONDS, async () => {
    await git(vault, ["fetch", "-q", "origin", "main"]);
    const scratch = await mkdtemp(path.join(os.tmpdir(), "x-ingest-"));
    let outcome: CommitOutcome;
    let held: HeldPost[] = [];
    try {
      await git(vault, ["worktree", "add", "-q", "--detach", scratch, "origin/main"]);
      await writeFiles(scratch, files);
      const scan = options.screen ?? gitleaksScanner(options.gitleaksConfig ?? process.env.X_INGEST_GITLEAKS_CONFIG ?? DEFAULT_GITLEAKS_CONFIG);
      const screened = await screenPosts(scratch, files, scan);
      held = screened.held;
      for (const rel of screened.heldPaths) await rm(path.join(scratch, rel), { force: true });
      outcome = await commitAndPush(scratch, options.message, options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
    } finally {
      await git(vault, ["worktree", "remove", "--force", scratch]).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
      await git(vault, ["worktree", "prune"]).catch(() => undefined);
    }
    if (!outcome.committed) return held.length > 0 ? { committed: false, held } : { committed: false };
    const revealWarning = await revealLiveVault(vault);
    const result: PublishResult = { committed: true };
    if (revealWarning) result.revealWarning = revealWarning;
    if (outcome.checkSkipped) result.checkSkipped = outcome.checkSkipped;
    if (held.length > 0) result.held = held;
    return result;
  });
}
