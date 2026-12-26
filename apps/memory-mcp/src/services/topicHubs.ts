// Stdio-only: runs the vault's own python and git in the vault checkout.
// Never import this from src/worker.ts — CF Workers has no filesystem or process.
//
// argus#1053. The vault builds its topic hubs (TOPICS/<slug>.md and the root
// MEMORY.md) from every memory's `topics:` frontmatter with its own
// scripts/generate_topic_hubs.py. A memory written without regenerating them is
// listed in no hub, so the vault lint reports it `unreachable-memory` (and its
// topic `topic-hub-missing`) until the nightly vault-maintain run. This runs
// that generator inside the write's scratch worktree so the hub changes land in
// the same commit as the memory.
//
// The vault owns the hub format, so this shells out to its generator rather than
// carrying a second renderer. Regeneration runs over the whole worktree and the
// result is cut back to the touched topics: anything it would also rewrite (a
// stale hub, another writer's drift) stays the nightly job's.
//
// context#445: a hub the write tips over its cap is split in the same commit
// (`--split --only <touched topics and their ancestors>`), so the vault lint's
// size-cap never goes red between nightly runs. The split re-tags memories into
// new sub-hubs; those sub-hubs are kept, and the re-tagged memory files ride the
// same commit because the mirror stages all of MEMORY/.
import { execFile } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readFrontmatter } from "../utils/frontmatter.js";
import { boundMs } from "./mirrorPhases.js";

const execFileAsync = promisify(execFile);

const GENERATOR = "scripts/generate_topic_hubs.py";
const HUB_DIR = "TOPICS";
const ROOT_INDEX = "MEMORY.md";
const GENERATOR_TIMEOUT_MS = 60_000;
// A parent chain this deep is a cycle in a hand-edited vault, not a hierarchy.
const MAX_ANCESTOR_DEPTH = 8;

export interface TopicHubResult {
  // Set when the write should be reported with a caveat; the memory is written either way.
  warning?: string;
}

const hubPath = (slug: string): string => `${HUB_DIR}/${slug}.md`;

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false
  );
}

// Every hub or root-index file the generator left different from HEAD:
// [porcelain status, vault-relative path]. `-uall` lists a new hub by file, not by folder.
async function changedHubFiles(vault: string): Promise<{ status: string; file: string }[]> {
  const { stdout } = await execFileAsync("git", ["status", "--porcelain", "-z", "-uall", "--", HUB_DIR, ROOT_INDEX], {
    cwd: vault,
  });
  return stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({ status: entry.slice(0, 2), file: entry.slice(3) }));
}

// Back to what the worktree started with: a tracked file is restored, one the
// generator created is removed. Touches hub files only, never the memory page.
async function revert(vault: string, changes: readonly { status: string; file: string }[]): Promise<void> {
  for (const { status, file } of changes) {
    if (status === "??") await rm(path.join(vault, file), { force: true });
    else await execFileAsync("git", ["checkout", "--", file], { cwd: vault });
  }
}

// The touched topics plus every hub above them: a new stub is listed by its
// parent, and a broad hub's count of its children's memories moves with it.
async function withAncestors(vault: string, topics: readonly string[]): Promise<Set<string>> {
  const keep = new Set<string>();
  for (const topic of topics) {
    let slug: string | null = topic;
    for (let depth = 0; slug !== null && !keep.has(slug) && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      keep.add(slug);
      const text: string | null = await readFile(path.join(vault, hubPath(slug)), "utf8").catch(() => null);
      slug = text === null ? null : readFrontmatter(text).scalar("parent");
    }
  }
  return keep;
}

// Sub-hubs a split created ("  split <parent> -> <child> (N memories re-tagged)"), whose new
// files the cut-back must keep. A child can itself be split, so every child is listed.
function splitChildren(output: string): string[] {
  return [...output.matchAll(/^\s*split \S+ -> (\S+) \(\d+ memories re-tagged\)/gm)].map((match) => match[1]);
}

function overCapHubs(output: string, keep: ReadonlySet<string>): string[] {
  return [...output.matchAll(/over the \d+ B cap: (\S+)/g)].map((match) => match[1]).filter((slug) => keep.has(slug));
}

/**
 * Regenerates the hubs for `topics` (and the root index) in the vault checkout
 * at `vault`, leaving the changes uncommitted for the caller's commit.
 *
 * Never throws and never blocks the memory: the store holds the authoritative
 * copy, so a generator that is missing or fails costs a warning and a memory
 * that stays unreachable until the nightly run, with every hub file back as it
 * was. A touched hub that this write pushes over its cap is split here; one that
 * cannot be split (no shared word to name a sub-topic) is left to the nightly run.
 */
export async function regenerateTopicHubs(vault: string, topics: readonly string[]): Promise<TopicHubResult> {
  // A vault with no hub tree has no hubs to keep in step; the generator's absence
  // only matters where there are hubs for it to rebuild.
  if (!(await exists(path.join(vault, HUB_DIR)))) return {};
  if (!(await exists(path.join(vault, GENERATOR)))) {
    return {
      warning:
        `topic hubs were not regenerated: the vault has no ${GENERATOR}, so the memory is unreachable ` +
        `from its hubs until the nightly vault-maintain run`,
    };
  }

  // Before the run: the hubs a split may touch. Re-read after it, since a new stub's parent exists only then.
  const splittable = await withAncestors(vault, topics);
  const python = process.env.CAIRN_PYTHON ?? "python3";
  const run = (extra: string[]) =>
    execFileAsync(python, [GENERATOR, "--apply", "--root", vault, ...extra], { cwd: vault, timeout: boundMs("the topic hub generator", GENERATOR_TIMEOUT_MS) });

  let output: string;
  try {
    try {
      ({ stdout: output } = await run(["--split", "--only", [...splittable].join(",")]));
    } catch (err) {
      // A vault checkout from before `--only` exists rejects the flag: regenerate without the split.
      if (!/unrecognized arguments/.test((err as { stderr?: string }).stderr ?? "")) throw err;
      await revert(vault, await changedHubFiles(vault));
      ({ stdout: output } = await run([]));
    }
  } catch (err) {
    await revert(vault, await changedHubFiles(vault)).catch(() => undefined);
    const stderr = (err as { stderr?: string }).stderr?.trim();
    const reason = stderr || (err instanceof Error ? err.message : String(err));
    return {
      warning:
        `topic hubs were not regenerated (${reason.split("\n").slice(-1)[0]}): the memory is unreachable ` +
        `from its hubs until the nightly vault-maintain run`,
    };
  }

  const keep = await withAncestors(vault, topics);
  for (const slug of splittable) keep.add(slug);
  for (const child of splitChildren(output)) keep.add(child);
  const changes = await changedHubFiles(vault);
  const outside = changes.filter(({ file }) => file !== ROOT_INDEX && !keep.has(path.basename(file, ".md")));
  await revert(vault, outside);

  const over = overCapHubs(output, keep);
  return over.length > 0
    ? {
        warning:
          `topic hub ${over.join(", ")} is still over its size cap after the split (no sub-topic to name); ` +
          `the nightly vault-maintain run retries it`,
      }
    : {};
}
