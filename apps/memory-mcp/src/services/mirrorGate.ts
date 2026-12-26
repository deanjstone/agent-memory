// Stdio-only: spawns the vault's own scripts and git in a vault checkout.
// Never import this from src/worker.ts — CF Workers has no filesystem or process.
//
// memory-mcp#5 (argus-config#1020, context#417): every mirror push goes straight to
// context `main` with no PR, and the vault's CI skips a push whose commit is a
// `memory: ... via ...` one, so nothing checked these pushes before or after. On
// 2026-11-13 that left `main` red (size-cap, wikilink-unresolved) for days, and a red
// `main` now holds every other writer's push.
//
// The owner's decision (memory-mcp#5, 2026-11-16): auto-repair, then hold. Before a push
// the vault's own `scripts/check.sh --lint-only` runs on the exact commit. A red commit is repaired
// once (regenerate every topic hub, splitting those over their cap) and checked again;
// it is pushed only if that passes. Otherwise it is held in a local ref, never pushed, and
// the writer gets an error. The store holds the authoritative copy, so a held commit loses
// nothing: the store→files reconciler mirrors the row again on its next run.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { boundMs, remainingMs } from "./mirrorPhases.js";

const execFileAsync = promisify(execFile);

export const CHECK_SCRIPT = "scripts/check.sh";
const GENERATOR = "scripts/generate_topic_hubs.py";
// memory-mcp#24: the gate runs the check with --lint-only, which leaves out the vault's
// unit-test steps (`-m unittest`; the lints and self-tests still run). The full check
// took about 200s on homelab, 150 to 180s of it test_vault_maintain.py, so it outran the
// write's 85s deadline and every mirror commit was held. A mirror commit changes only
// memory files and hubs, so the vault's unit tests cannot be affected by it, and the
// vault's CI already uses the flag for a change that touches only vault content
// (context#468). Measured on homelab on 2026-11-26, under host IO pressure (some avg60
// about 35%): 13.7 to 17.3s over three runs. The cap is four times the slowest of them,
// still inside the write's deadline. It holds the kb git lock, which every other
// writer on the machine waits on, so a hung check is still killed.
export const CHECK_ARGS = ["--lint-only"];
export const DEFAULT_CHECK_TIMEOUT_MS = 70 * 1000;
const REPAIR_TIMEOUT_MS = 2 * 60 * 1000;
const CHECK_TAIL_LINES = 25;
// The lint's own findings (file, line, link) are what a writer needs; the check's output
// tail carries only per-rule counts. memory-mcp#109: a held write must name the page.
const FINDING_LINES = 20;
// Held commits are evidence, not state: a red main makes every reconciler run (every 20
// minutes) hold another one, so the oldest are dropped past this many.
const MAX_HELD_REFS = 20;

export const HELD_REF_PREFIX = "refs/memory-mcp/held";

/** The commit was not pushed; the message says why and where it is kept. */
export class MirrorHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorHeldError";
  }
}

export interface HeldCommit {
  ref: string;
  commit: string;
  committedAt: string;
  subject: string;
}

export interface GateResult {
  /** Set when the gate did something the writer should know: a repair, or no check to run. */
  note?: string;
}

interface CheckOutcome {
  passed: boolean;
  /** Why it did not pass: "exit 1", "timed out after 400ms", "could not run: ...". */
  reason?: string;
  tail: string;
  /** The vault lint's finding lines, one per line, empty when the check wrote no report. */
  findings: string;
}

// The vault's check writes its lint report (markdown) to $VAULT_LINT_REPORT. Its findings
// sit in fenced blocks under a per-rule <details> summary; keep the lines inside the fences.
export function lintFindings(report: string): string {
  const findings: string[] = [];
  let inFence = false;
  for (const line of report.split("\n")) {
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence && line.trim() !== "") findings.push(line);
  }
  const shown = findings.slice(0, FINDING_LINES);
  if (findings.length > FINDING_LINES) shown.push(`... ${findings.length - FINDING_LINES} more`);
  return shown.join("\n");
}

let warnedNoCheck = false;

const tail = (text: string, lines: number): string => text.trimEnd().split("\n").slice(-lines).join("\n");

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: dir });
  return stdout;
}

function gitErrorText(err: unknown): string {
  const stderr = (err as { stderr?: string }).stderr;
  return (stderr && stderr.trim()) || (err instanceof Error ? err.message : String(err));
}

const exists = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false
  );

function checkTimeoutMs(): number {
  const raw = Number(process.env.CAIRN_CHECK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CHECK_TIMEOUT_MS;
}

// Runs the vault's check in `dir` and never throws: a check that cannot run is a failed check.
async function runVaultCheck(dir: string, timeoutMs: number): Promise<CheckOutcome> {
  const reportDir = await mkdtemp(path.join(os.tmpdir(), "memory-mcp-lint-"));
  try {
    return await runVaultCheckWithReport(dir, timeoutMs, path.join(reportDir, "lint-report.md"));
  } finally {
    await rm(reportDir, { recursive: true, force: true });
  }
}

async function runVaultCheckWithReport(dir: string, timeoutMs: number, reportPath: string): Promise<CheckOutcome> {
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; error?: Error; timedOut: boolean }>(
    (resolve) => {
      const child = spawn("bash", [CHECK_SCRIPT, ...CHECK_ARGS], {
        cwd: dir,
        env: { ...process.env, VAULT_LINT_REPORT: reportPath },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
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
        resolve({ code: null, signal: null, output, error, timedOut });
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, output, timedOut });
      });
    }
  );
  if (outcome.code === 0) return { passed: true, tail: tail(outcome.output, CHECK_TAIL_LINES), findings: "" };
  const reason = outcome.error
    ? `could not run: ${outcome.error.message}`
    : outcome.timedOut
      ? `timed out after ${timeoutMs}ms`
      : `exit ${outcome.code ?? outcome.signal}`;
  const report = await readFile(reportPath, "utf8").catch(() => "");
  return { passed: false, reason, tail: tail(outcome.output, CHECK_TAIL_LINES), findings: lintFindings(report) };
}

// Regenerates every hub in `dir` and splits those over their cap. Unlike the write's own
// regenerateTopicHubs, the result is not cut back to the touched topics: the point is to
// fix whatever the check is red about. Returns the reason it could not run, or whether it
// changed anything. The vault's generator no longer takes --split ("unrecognized arguments"),
// which is not a failed repair: regenerate without the flag, as topicHubs.ts does.
async function repairHubs(dir: string): Promise<{ changed: boolean } | { failed: string }> {
  if (!(await exists(path.join(dir, GENERATOR)))) return { failed: `the vault has no ${GENERATOR}` };
  const python = process.env.CAIRN_PYTHON ?? "python3";
  const regenerate = (extra: string[]) =>
    execFileAsync(python, [GENERATOR, "--apply", ...extra, "--root", dir], {
      cwd: dir,
      timeout: boundMs("the hub repair", REPAIR_TIMEOUT_MS),
    });
  try {
    try {
      await regenerate(["--split"]);
    } catch (err) {
      if (!/unrecognized arguments/.test((err as { stderr?: string }).stderr ?? "")) throw err;
      await regenerate([]);
    }
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    return { failed: `${GENERATOR} failed: ${(stderr || (err instanceof Error ? err.message : String(err))).split("\n").slice(-1)[0]}` };
  }
  return { changed: (await git(dir, ["status", "--porcelain"])).trim() !== "" };
}

// After a hold: does the commit's parent (what the push would land on) pass the check? That
// tells "this commit broke the vault" from "origin/main was already red".
async function baselineVerdict(dir: string, timeoutMs: number): Promise<string> {
  try {
    const parent = (await git(dir, ["rev-parse", "HEAD~1"])).trim();
    const baseline = await mkdtemp(path.join(os.tmpdir(), "context-gate-base-"));
    await git(dir, ["worktree", "add", "-q", "--detach", baseline, parent]);
    try {
      if (!(await exists(path.join(baseline, CHECK_SCRIPT)))) return "baseline: the commit's parent has no scripts/check.sh";
      const verdict = await runVaultCheck(baseline, timeoutMs);
      return verdict.passed
        ? "baseline: the check passes without this commit, so this commit's files broke it"
        : "baseline: the check also fails on the commit's parent; main is already red, fix it first";
    } finally {
      await git(dir, ["worktree", "remove", "--force", baseline]).catch(() => undefined);
      await rmdir(baseline).catch(() => undefined);
    }
  } catch (err) {
    return `baseline: could not be determined: ${gitErrorText(err)}`;
  }
}

// The held ref already keeping this tree, if one does. A red main makes every reconciler run hold
// the same pending content again, so without this one page took up a ref per run (memory-mcp#120).
async function heldRefWithTree(dir: string, tree: string): Promise<string | null> {
  const refs = (await git(dir, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", HELD_REF_PREFIX]))
    .split("\n")
    .filter(Boolean);
  for (const ref of refs) {
    if ((await git(dir, ["rev-parse", `${ref}^{tree}`])).trim() === tree) return ref;
  }
  return null;
}

async function holdCommit(dir: string, commit: string): Promise<string> {
  const tree = (await git(dir, ["rev-parse", `${commit}^{tree}`])).trim();
  const kept = await heldRefWithTree(dir, tree);
  if (kept) return kept;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const ref = `${HELD_REF_PREFIX}/${stamp}-${commit.slice(0, 8)}`;
  await git(dir, ["update-ref", ref, commit]);
  const refs = (await git(dir, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", HELD_REF_PREFIX]))
    .split("\n")
    .filter(Boolean);
  for (const old of refs.slice(MAX_HELD_REFS)) await git(dir, ["update-ref", "-d", old]).catch(() => undefined);
  return ref;
}

/**
 * Runs the vault's check on the commit at HEAD of the scratch worktree `dir`, repairing
 * once if it is red. Resolves when the commit may be pushed (HEAD may have been amended by
 * the repair); throws MirrorHeldError, with the commit kept in a held ref, when it may not.
 * A vault with no scripts/check.sh is pushed ungated, with a line on stderr.
 */
export async function gateCommit(dir: string): Promise<GateResult> {
  if (!(await exists(path.join(dir, CHECK_SCRIPT)))) {
    if (!warnedNoCheck) {
      warnedNoCheck = true;
      process.stderr.write(`memory-mcp: ${CHECK_SCRIPT} not found in the vault; mirror pushes are not checked\n`);
    }
    return {};
  }
  // Capped by what is left of the write's budget (memory-mcp#23), so a hung check ends the
  // write with an answer instead of outlasting the caller.
  const timeoutMs = boundMs("the vault check", checkTimeoutMs());
  const first = await runVaultCheck(dir, timeoutMs);
  if (first.passed) return {};

  const original = (await git(dir, ["rev-parse", "HEAD"])).trim();
  const repair = await repairHubs(dir);
  let failure = first;
  let repairNote: string;
  if ("failed" in repair) {
    repairNote = `the auto-repair could not run (${repair.failed})`;
  } else if (!repair.changed) {
    repairNote = "the auto-repair (regenerate and split the topic hubs) changed nothing";
  } else {
    const message = (await git(dir, ["log", "-1", "--format=%B"])).trimEnd();
    await git(dir, ["add", "-A"]);
    await git(dir, [
      "commit",
      "-q",
      "--amend",
      "-m",
      `${message}\n\nauto-repair: regenerated topic hubs (${GENERATOR} --split) after the vault check failed`,
    ]);
    const second = await runVaultCheck(dir, boundMs("the second vault check", checkTimeoutMs()));
    if (second.passed) {
      return {
        note: `the vault check failed on this commit (${first.reason}), so the topic hubs were auto-repaired in the same commit and the check then passed`,
      };
    }
    failure = second;
    repairNote = `the auto-repair changed the hubs but the check still failed (${second.reason})`;
  }

  const baseline = await baselineVerdict(dir, Math.min(checkTimeoutMs(), Math.max(1_000, remainingMs())));
  const ref = await holdCommit(dir, original);
  throw new MirrorHeldError(
    `the mirror commit was held and NOT pushed: the vault's local check failed (${first.reason}) and ${repairNote}. ` +
      `The store holds the memory; the reconciler mirrors it again on its next run. ` +
      `The commit is kept at ${ref} (git show ${ref}).\n` +
      (failure.findings ? `Findings (the page and the line that failed):\n${failure.findings}\n` : "") +
      `${failure.tail}\n${baseline}`
  );
}

/** Commits held by the gate in `vault`, newest first. */
export async function listHeldCommits(vault: string): Promise<HeldCommit[]> {
  const out = await git(vault, [
    "for-each-ref",
    "--sort=-creatordate",
    "--format=%(refname)%09%(objectname:short)%09%(creatordate:iso-strict)%09%(subject)",
    HELD_REF_PREFIX,
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, commit, committedAt, ...subject] = line.split("\t");
      return { ref, commit, committedAt, subject: subject.join("\t") };
    });
}

/** Drops every held ref in `vault`: they are superseded once a run mirrors the store cleanly. */
export async function clearHeldCommits(vault: string): Promise<void> {
  for (const { ref } of await listHeldCommits(vault)) await git(vault, ["update-ref", "-d", ref]);
}
