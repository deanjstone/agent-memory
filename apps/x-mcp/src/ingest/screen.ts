import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { PlannedFile } from "./plan";

const execFileAsync = promisify(execFile);

/**
 * The scan the global pre-commit hook runs (hooks/git/pre-commit, config#2024), with the same
 * config. The ingest runs it per post before the commit, so one post with a hit is held back and
 * the rest publish. The hook still runs on the commit; this only decides which posts reach it.
 */
export const DEFAULT_GITLEAKS_CONFIG = path.join(os.homedir(), "repos", "config", "scripts", "public-safe.gitleaks.toml");

export interface HeldPost {
  postId: string;
  /** Rule ids only. The matched text is never read into the result or the log. */
  rules: string[];
}

/** Stages the given scratch-worktree paths, scans them, unstages them, and returns the rule ids hit. */
export type LeakScanner = (scratch: string, paths: string[]) => Promise<string[]>;

// A note is x_<handle>_<id>.md; an attachment is x_<handle>_<id>_<n>.<ext>. X post ids are 19 digits;
// the six-digit floor keeps a short handle suffix from being read as one.
const POST_FILE = /^x_.+_(\d{6,})(?:_\d+)?\.[^./]+$/;

export function postIdOf(relativePath: string): string | undefined {
  const match = POST_FILE.exec(path.basename(relativePath));
  return match?.[1];
}

/** A post's note and attachments, keyed by post id. A file with no post id is its own group. */
export function groupByPost(files: PlannedFile[]): Map<string, PlannedFile[]> {
  const groups = new Map<string, PlannedFile[]>();
  for (const file of files) {
    const key = postIdOf(file.path) ?? file.path;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  return groups;
}

/**
 * Scans each post's files. A post with a hit is reported and its paths are returned, so the caller
 * can keep them out of the commit; the clean posts are left for it to commit.
 */
export async function screenPosts(
  scratch: string,
  files: PlannedFile[],
  scan: LeakScanner
): Promise<{ held: HeldPost[]; heldPaths: string[] }> {
  const held: HeldPost[] = [];
  const heldPaths: string[] = [];
  for (const [postId, group] of groupByPost(files)) {
    const paths = group.map((file) => file.path);
    const rules = await scan(scratch, paths);
    if (rules.length === 0) continue;
    held.push({ postId, rules: [...new Set(rules)].sort() });
    heldPaths.push(...paths);
  }
  return { held, heldPaths };
}

interface GitleaksReportEntry {
  RuleID?: unknown;
}

// `--report-path -` writes the JSON report to stdout, and `--redact` blanks Match and Secret in it.
// Only RuleID is read; the logs go to stderr.
async function gitleaksProtect(scratch: string, configPath: string): Promise<string[]> {
  try {
    await execFileAsync(
      "gitleaks",
      ["protect", "--staged", "--redact", "--no-banner", "--report-format", "json", "--report-path", "-", "--config", configPath],
      { cwd: scratch, maxBuffer: 16 * 1024 * 1024 }
    );
    return [];
  } catch (error) {
    const exitCode = (error as { code?: unknown }).code;
    if (exitCode === "ENOENT") {
      throw new Error("gitleaks is not on PATH. Refusing to publish posts that were not scanned.");
    }
    if (exitCode !== 1) {
      throw new Error(`could not scan posts with gitleaks (config ${configPath}); nothing was published`);
    }
    const entries = JSON.parse(String((error as { stdout?: unknown }).stdout ?? "[]")) as GitleaksReportEntry[];
    return entries.map((entry) => String(entry.RuleID ?? "unknown"));
  }
}

export function gitleaksScanner(configPath: string): LeakScanner {
  return async (scratch, paths) => {
    await access(configPath).catch(() => {
      throw new Error(`gitleaks config not found at ${configPath}. Refusing to publish posts that were not scanned.`);
    });
    await execFileAsync("git", ["add", "--", ...paths], { cwd: scratch });
    try {
      return await gitleaksProtect(scratch, configPath);
    } finally {
      await execFileAsync("git", ["reset", "-q", "--", ...paths], { cwd: scratch });
    }
  };
}
