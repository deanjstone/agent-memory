// Scope lookup behind the SessionStart signal (argus#268).
//
// argus#268 asks for a one-line signal on repo arrival: "N memory entries
// tagged for this repo", with agent judgment pulling the detail. The matching
// logic is this package's scope rather than the hook's, so it lives here and
// the hook calls it — see src/scope-signal.ts for the entrypoint.
//
// WHY THIS READS FILES AND NOT THE STORE.
//
// The consumer is a SessionStart hook. It runs before a session starts, must
// never be slow, and has to work on a machine with no credentials exported and
// no network — the same constraints that made carryover-signal.sh resolve `gh`
// explicitly and degrade to silence. Reading the vault's mirror files needs
// none of those things and costs a directory scan.
//
// It is also the correct authority, not merely the convenient one. context#153
// settled that the file is the memory and Supabase is a rebuildable index, and
// ADR-005's reconciler exists precisely to keep the files in step with writes
// that arrive by other routes. The one thing this misses is a non-stdio write
// made since the last reconciler run, bounded by that timer's 20-minute period.
// A signal that is at most 20 minutes stale is the right trade against a hook
// that blocks session start on a network round trip.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { APPLIES_TO_BROAD_DOMAINS } from "../constants.js";
import { isBroadDomain, isValidAppliesToScope } from "../utils/appliesTo.js";
import { readFrontmatter } from "../utils/frontmatter.js";
import { memoryReadDirs, vaultPath } from "../utils/vaultPaths.js";

export interface ScopedMemory {
  name: string;
  file: string;
  scopes: string[];
}

export interface ScopeLookupResult {
  /** Memories whose applies_to intersects the requested scopes. */
  matched: ScopedMemory[];
  count: number;
  /**
   * Of those, how many name the repo itself rather than a broad domain.
   *
   * Kept separate because conflating the two makes the signal lie. Measured on
   * the live vault: 3 files carry applies_to and exactly one names a repo, so
   * a single total reported "8 entries tagged for argus" and the identical
   * "8 entries tagged for budget" — none of which were tagged for either.
   */
  repoCount: number;
  /** Memory files considered, so "empty vault" is distinguishable from "no matches". */
  scanned: number;
}

// THREE `applies_to` shapes, not one — readFrontmatter's list() reads them all.
// The block list is what the mirror writes, but the corpus predates the mirror
// writing this field at all, and most of it uses the scalar form —
// `applies_to: all-repos` on a single line. An earlier reader here handled only
// the block list and silently skipped two real memories in the live vault,
// which is precisely the failure the field exists to prevent. The inline flow
// list is accepted too, since YAML allows it and a hand-edit may well use it.
//
// Anything a scope cannot be parsed out of reads as unset. Prose is the failure
// the corpus actually exhibits — 3 of 120 files carried `applies_to` as a
// sentence — and `isValidAppliesToScope` is what separates `all-repos` from
// `all repos really` without the reader needing its own idea of a scope.
//
// Drop anything that is not a scope, rather than the whole list. A file with
// one good scope and one typo should still be findable by the good one.
function keepValid(scopes: string[]): string[] {
  return scopes.map((s) => s.toLowerCase()).filter((s) => isValidAppliesToScope(s));
}

// The config repo is being renamed argus-config -> config (argus-config#1966). Memories name it
// either way, so a lookup under one name finds both.
const CONFIG_REPO_NAMES = ["argus-config", "config"];
const repoNames = (scope: string): string[] => (CONFIG_REPO_NAMES.includes(scope) ? CONFIG_REPO_NAMES : [scope]);

/**
 * Count memories on disk whose `applies_to` names any of `scopes`.
 *
 * Matching is an intersection, not a subset test: one shared scope is a match.
 * `all-repos` carries no special meaning here — a caller that wants it included
 * asks for it, which is what scopesForRepo does.
 */
export async function countMemoriesForScopes(
  scopes: readonly string[],
  repo: string | null = null
): Promise<ScopeLookupResult> {
  const wanted = new Set(scopes.map((s) => s.toLowerCase()).flatMap(repoNames));
  const repoScopes = repo === null ? [] : repoNames(repo.toLowerCase());
  // Both layouts' directories (ADR-009): a vault mid-move holds pages in
  // either, and a page is never in both. A directory that is not there is
  // skipped; with neither, no vault or nothing migrated yet, and the caller —
  // a signal that prints nothing when the count is zero — wants silence.
  const files: { dir: string; entry: string }[] = [];
  for (const dir of memoryReadDirs(vaultPath())) {
    const entries = await readdir(dir).catch(() => [] as string[]);
    files.push(...entries.map((entry) => ({ dir, entry })));
  }
  files.sort((a, b) => a.entry.localeCompare(b.entry));

  const matched: ScopedMemory[] = [];
  let repoCount = 0;
  let scanned = 0;

  for (const { dir, entry } of files) {
    if (!entry.endsWith(".md")) continue;
    scanned++;

    let contents: string;
    try {
      contents = await readFile(path.join(dir, entry), "utf8");
    } catch {
      continue;
    }

    const frontmatter = readFrontmatter(contents);
    const fileScopes = keepValid(frontmatter.list("applies_to"));
    if (!fileScopes.some((s) => wanted.has(s))) continue;

    matched.push({
      name: frontmatter.scalar("name") ?? entry.replace(/\.md$/, ""),
      file: entry,
      scopes: fileScopes,
    });
    if (fileScopes.some((s) => repoScopes.includes(s))) repoCount++;
  }

  return { matched, count: matched.length, repoCount, scanned };
}

/**
 * The scope set to ask about on arrival in `repo` on a machine in `domain`.
 *
 * `all-repos` is added by the caller rather than special-cased in the matcher,
 * so that a lookup which genuinely wants only one repo's memories can ask for
 * exactly that.
 */
export function scopesForRepo(repo: string | null, domain: string): string[] {
  if (!isBroadDomain(domain)) {
    throw new Error(
      `"${domain}" is not a broad domain — expected one of ${APPLIES_TO_BROAD_DOMAINS.join(", ")}`
    );
  }
  const scopes = repo ? [repo.toLowerCase()] : [];
  scopes.push("all-repos");
  // A machine domain that is itself "all-repos" would duplicate; the domain
  // list makes that impossible today, but dedupe rather than rely on it.
  if (domain !== "all-repos") scopes.push(domain);
  return scopes;
}

/**
 * The one line the SessionStart hook prints, or "" when there is nothing to say.
 *
 * Empty on zero is the contract, not a nicety: argus-config#126's carryover
 * signal prints nothing when its counts are zero, and a signal that speaks every
 * session — including to say "nothing" — is one that stops being read.
 */
export function formatScopeSignal(result: ScopeLookupResult, repo: string | null): string {
  if (result.count === 0) return "";

  const noun = (n: number) => (n === 1 ? "entry" : "entries");
  const domainCount = result.count - result.repoCount;

  // No repo, or nothing tagged for it: say what is true rather than attaching
  // the repo's name to a count it did not contribute to.
  if (!repo || result.repoCount === 0) {
    const verb = result.count === 1 ? "applies" : "apply";
    return `Memory (scope): ${result.count} ${noun(result.count)} ${verb} to this machine.`;
  }

  if (domainCount === 0) {
    return `Memory (scope): ${result.repoCount} ${noun(result.repoCount)} tagged for ${repo}.`;
  }

  return (
    `Memory (scope): ${result.repoCount} ${noun(result.repoCount)} tagged for ${repo}, ` +
    `${domainCount} more for this machine.`
  );
}
