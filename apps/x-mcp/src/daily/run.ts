import { spawn } from "node:child_process";

import type { EnsureResult } from "./reauth-issue";

/** The `ingest` command exits 2 for SessionError/BookmarksAuthError; 1 is any other failure. */
export const SESSION_EXPIRED_EXIT = 2;

export type Step = "ingest" | "distil";

export interface DailyDeps {
  /** Runs `cli <step> <args>` and resolves to its exit code. */
  runStep: (step: Step, args: string[]) => Promise<number>;
  ensureReauthIssue: (detail: string) => Promise<EnsureResult>;
  log: (line: string) => void;
}

export interface DailyOptions {
  vault: string;
  /** Cap on bookmarks read in the one daily pass. */
  ingestMax: number;
  /** Cap on posts distilled in one run. */
  distilMax: number;
}

/**
 * The daily X pull: one capped bookmarks pass, then distil, ahead of vault-maintain.
 *
 * An expired session is not retried and not worked around: the one open re-auth issue is
 * ensured, distil is skipped and the run exits 2. Any other ingest failure still lets distil
 * work through posts already in the vault, and the run exits 1. The exit code is the first
 * failure's, so a good distil never hides a bad ingest.
 */
export async function runDailyPull(deps: DailyDeps, options: DailyOptions): Promise<number> {
  const ingestCode = await deps.runStep("ingest", ["--vault", options.vault, "--max", String(options.ingestMax)]);

  if (ingestCode === SESSION_EXPIRED_EXIT) {
    deps.log("x-daily-pull: the X session expired; not retrying. Ensuring the re-auth issue.");
    try {
      const result = await deps.ensureReauthIssue("ingest exited 2: SessionError or BookmarksAuthError (see the service journal)");
      deps.log(`x-daily-pull: re-auth issue ${result.action}.`);
    } catch (error) {
      deps.log(`x-daily-pull: could not ensure the re-auth issue: ${error instanceof Error ? error.message : String(error)}`);
    }
    return SESSION_EXPIRED_EXIT;
  }
  if (ingestCode !== 0) deps.log(`x-daily-pull: ingest failed (exit ${ingestCode}); distilling what is already in the vault.`);

  const distilCode = await deps.runStep("distil", ["--vault", options.vault, "--max", String(options.distilMax)]);
  if (distilCode !== 0) deps.log(`x-daily-pull: distil failed (exit ${distilCode}).`);

  return ingestCode === 0 && distilCode === 0 ? 0 : 1;
}

/** Runs a sibling CLI command in a child process, inheriting stdio so the journal gets its output. */
export function spawnCliStep(cliPath: string): DailyDeps["runStep"] {
  return (step, args) =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, step, ...args], { stdio: "inherit" });
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
}
