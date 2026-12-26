import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// A throwaway git checkout of this package, with a bare local origin, for the
// scripts that refuse to run unless the checkout is exactly origin/deploy
// (scripts/require-deploy-checkout.sh). The real repo's checkout is never at
// deploy in a test run, so each case builds its own.

export const PACKAGE_DIR = path.resolve(__dirname, "../../..");

const identity = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...identity },
  }).trim();

export interface DeployCheckout {
  /** The throwaway checkout: a copy of the listed package paths, committed on main. */
  repo: string;
  /** The bare origin the checkout pushes to. */
  origin: string;
  /** The directory both live in, for the caller to remove. */
  work: string;
}

/**
 * Copies the listed package-relative paths into a new git checkout and commits them.
 * With `deployAtHead` the bare origin also gets a `deploy` branch at that commit, so
 * the guard passes; without it the origin has only `main`.
 */
export function makeCheckout(paths: string[], deployAtHead: boolean): DeployCheckout {
  const work = mkdtempSync(path.join(tmpdir(), "memory-mcp-checkout-"));
  const origin = path.join(work, "origin.git");
  const repo = path.join(work, "repo");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  for (const relative of paths) {
    const target = path.join(repo, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(PACKAGE_DIR, relative), target, { recursive: true });
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  if (deployAtHead) git(repo, "push", "-q", "origin", "main:deploy");
  return { repo, origin, work };
}
