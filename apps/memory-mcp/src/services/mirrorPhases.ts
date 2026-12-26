// Stdio-only: spawns child processes. Never import this from src/worker.ts.
//
// memory-mcp#23: on homelab a memory_remember gave no answer within the caller's 120 s,
// repeatedly, and the journal could not say which step of the mirror write was slow. Three
// things live here so the next hang names itself and cannot go silent:
//
//   - a phase log on stderr: a `start` line before each step and a `done` line with its
//     duration after, so a step that never finishes is the last `start` in the journal;
//   - runBounded: runs a command with a hard timeout, in its own session, so a git that
//     waits on credentials or a stalled network is killed and cannot reach a terminal;
//   - a budget: the whole write must answer before the caller gives up, so each step gets
//     at most what is left of it.
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";

/** A step took longer than it was allowed, or the budget for the whole write ran out. */
export class MirrorTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorTimeoutError";
  }
}

type Sink = (line: string) => void;

const stderrSink: Sink = (line) => {
  process.stderr.write(`${line}\n`);
};

let sink: Sink = stderrSink;

/** Redirects the phase log (tests); `null` restores stderr. */
export function setMirrorPhaseSink(next: Sink | null): void {
  sink = next ?? stderrSink;
}

export interface PhaseHandle {
  /** Writes the `done` line. Only the first call counts. */
  end(outcome?: string): void;
}

export function startPhase(name: string): PhaseHandle {
  const started = Date.now();
  let ended = false;
  sink(`memory-mcp: mirror phase=${name} start`);
  return {
    end(outcome = "ok") {
      if (ended) return;
      ended = true;
      sink(`memory-mcp: mirror phase=${name} done ms=${Date.now() - started} outcome=${outcome}`);
    },
  };
}

/** The innermost phase an error passed through, so a failed answer can name the step (memory-mcp#21). */
export function phaseOf(err: unknown): string | undefined {
  return err instanceof Error ? (err as Error & { mirrorPhase?: string }).mirrorPhase : undefined;
}

/** Marks `err` as coming from phase `name`, for an error built outside the phase's own function. */
export function inPhase<E extends Error>(name: string, err: E): E {
  if (!("mirrorPhase" in err)) Object.defineProperty(err, "mirrorPhase", { value: name });
  return err;
}

export async function phase<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const handle = startPhase(name);
  try {
    const value = await fn();
    handle.end("ok");
    return value;
  } catch (err) {
    handle.end(err instanceof MirrorTimeoutError ? "timed-out" : "failed");
    throw err instanceof Error ? inPhase(name, err) : err;
  }
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

interface Budget {
  deadlineAt: number;
  seconds: number;
}

const budgets = new AsyncLocalStorage<Budget>();

/** Runs `fn` with `seconds` to finish; every bounded step inside draws on it. */
export function withMirrorBudget<T>(seconds: number, fn: () => Promise<T>): Promise<T> {
  return budgets.run({ deadlineAt: Date.now() + seconds * 1000, seconds }, fn);
}

/** Milliseconds left of the enclosing budget, or Infinity outside one. */
export function remainingMs(): number {
  const budget = budgets.getStore();
  return budget ? budget.deadlineAt - Date.now() : Infinity;
}

/**
 * The time `what` may take: its own cap, or what is left of the budget when that is less.
 * Throws when nothing is left, so a step is never started that cannot finish in time.
 */
export function boundMs(what: string, capMs: number): number {
  const left = remainingMs();
  if (left <= 0) {
    const seconds = budgets.getStore()?.seconds;
    throw new MirrorTimeoutError(`the ${seconds}s mirror deadline ran out before ${what}`);
  }
  return Math.min(capMs, left);
}

// ---------------------------------------------------------------------------
// Bounded commands
// ---------------------------------------------------------------------------

const seconds = (ms: number): string => String(Math.round(ms / 100) / 10);

export interface BoundedOptions {
  cwd?: string;
  /** Hard limit; the whole process group is killed when it passes. */
  timeoutMs: number;
  /** Names the command in a timeout or failure message, e.g. `git push`. */
  what: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs a command and resolves with its output, like execFile, but with a hard timeout.
 *
 * The child gets its own session (`detached`), which takes it off the terminal, so an ssh
 * or git credential prompt cannot block on /dev/tty, and lets the timeout kill the whole
 * process group, ssh and hooks included. GIT_TERMINAL_PROMPT=0 stops git asking at all.
 * A non-zero exit rejects with `stderr` set, as execFile does, so callers reading it keep working.
 */
export function runBounded(
  command: string,
  args: string[],
  opts: BoundedOptions
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, opts.timeoutMs);

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(Object.assign(error, { stderr }));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(Object.assign(new MirrorTimeoutError(`${opts.what} timed out after ${seconds(opts.timeoutMs)}s`), { stderr }));
      } else if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          Object.assign(new Error(`${opts.what} failed (${code ?? signal})${stderr.trim() ? `: ${stderr.trim()}` : ""}`), {
            code,
            stderr,
            stdout,
          })
        );
      }
    });
  });
}
