// Stdio-only: shells out to `git` and touches the local filesystem.
// Never import this from src/worker.ts — CF Workers has no filesystem or git binary.
// See docs/decisions/adr-002-mcp-dual-write-path.md for the design this implements.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { MemoryType } from "../types.js";
import {
  CAIRN_ARCHIVE_MEMORY_SUBDIR,
  CAIRN_MEMORY_MAX_BYTES,
  MIRROR_DEADLINE_SECONDS,
  MIRROR_LOCK_SHARE,
  MIRROR_LOCK_WAIT_SECONDS,
  CAIRN_FALLBACK_TOPIC,
  CAIRN_RECONCILE_STATE_FILE,
  MEMORY_TYPE_VALUES,
} from "../constants.js";
import { hashMemoryBody } from "../utils/contentHash.js";
import { quoteYamlScalarIfNeeded, readFrontmatter, unquoteYamlScalar } from "../utils/frontmatter.js";
import { withVaultLock } from "./vaultLock.js";
import { mirrorFileNameFor } from "../utils/mirrorFileName.js";
import { normalizeTopics } from "../utils/topics.js";
import { deriveDescription } from "../utils/preferenceCandidates.js";
import { trimLinksForMirrorCap } from "../utils/memoryLinks.js";
import { regenerateTopicHubs } from "./topicHubs.js";
import { MirrorTimeoutError, boundMs, inPhase, phase, phaseOf, remainingMs, runBounded, startPhase, withMirrorBudget } from "./mirrorPhases.js";
import { clearHeldCommits, gateCommit, listHeldCommits, type HeldCommit } from "./mirrorGate.js";
import {
  CAIRN_INDEX_FILE,
  CAIRN_MEMORY_SUBDIR,
  memoryDir,
  memoryReadDirs,
  vaultPath as liveVaultPath,
} from "../utils/vaultPaths.js";

const execFileAsync = promisify(execFile);

// Set only inside withPublishedVault: the scratch worktree every mirror write
// lands in first, so nothing reaches the live tree before it is on origin.
//
// Per async context rather than one module-level variable, because two writes can
// now be in flight at once (memory-mcp#148): a memory_remember no longer waits
// behind the reconciler's batch. A shared variable would have the batch resolve
// its paths against the remember's tree halfway through.
const publishRoots = new AsyncLocalStorage<string>();

// The vault being written: that scratch worktree while one is open, otherwise
// the live vault Claude Code sessions, Obsidian and Syncthing all see.
function vaultPath(): string {
  return publishRoots.getStore() ?? liveVaultPath();
}

// Absolute path of the vault's memory directory (MEMORY/, ADR-009). Exported for the store→files
// reconciler, which has to enumerate existing mirror files to find the ones a
// Worker-side memory_forget orphaned (ADR-005).
export function contextMemoryDir(): string {
  return memoryDir(vaultPath());
}

// Every directory an existing page might be in. A reader that wants "is there a
// page for this key" asks all of them.
export function contextMemoryReadDirs(): string[] {
  return memoryReadDirs(vaultPath());
}

// Absolute path of the vault root. Exported so the reconciler resolves its
// durable marker inside the repository it commits to (ADR-006) rather than in
// the home directory, where nothing else can read it.
export function contextVaultPath(): string {
  return vaultPath();
}

// `warning` carries a non-fatal condition the caller should surface: the write
// landed on disk, but something about how it was committed needs saying (see
// commitAndPush's branch guard). `revealWarning` is the narrower case where the
// write IS published to origin/main and only the live vault's fast-forward was
// refused. They are kept apart because they need opposite responses: one means
// the memory is missing from main, the other that it is there and the local
// checkout is what needs attention.
//
// `archived` (context#360) is set when the body was over the vault's 5 KB cap:
// the mirror holds a summary and the full page is at that vault-relative path.
// The store keeps the full body either way, so the write itself is a success.
//
// `hubWarning` (argus#1053) is a third kind of caveat: the memory is written AND
// published, and only its topic hubs could not be regenerated or are over their
// cap. It is kept out of `warning` because mirrorStatusOf reads that one as
// "NOT pushed".
//
// `gateNote` (memory-mcp#5) is the same kind of caveat: the vault's pre-push check
// failed and the gate's auto-repair fixed it in this commit. A check that stays red
// is not a note but an error: the commit is held and nothing is pushed.
export type MirrorResult =
  | { ok: true; warning?: string; revealWarning?: string; hubWarning?: string; gateNote?: string; archived?: string }
  | { ok: false; error: string };

function fileNameFor(type: MemoryType, key: string): string {
  return mirrorFileNameFor(type, key);
}

// argus#268. A flat top-level key holding a YAML block sequence — the same
// "flat, never a nested metadata: block" rule the frontmatter already follows
// for `type` (context#161), and the form Obsidian reads back as a real list
// property rather than one long string.
//
// Absent scopes emit no key at all. The alternative, `applies_to:` with nothing
// after it, is the exact shape already sitting in the vault from the prose era
// and it parses as null — an empty key would be indistinguishable from a
// deliberate one and would make every file look scoped.
//
// Frontmatter keys this module composes itself. Everything else a file carries
// is the vault's, not the mirror's, and is carried forward untouched.
//
// `applies_to` is managed and therefore NOT carried forward: it comes from the
// store's column, and preserving a stale copy would mean the field could never
// be cleared once set.
//
// `topic` is managed so a stale pre-ADR-009 `topic:` line is dropped rather than
// carried forward beside `topics:` (argus#465).
//
// `topics` (ADR-009) is managed too: the store has no column for it, so it is
// read back from the file and re-emitted in one canonical position.
const MANAGED_FRONTMATTER_KEYS = new Set(["name", "description", "type", "topic", "topics", "applies_to", "status", "stale_after", "superseded_by", "superseded_at"]);

// Raw frontmatter lines for every key the mirror does not manage, in their
// original order, or "" when there are none.
//
// Measured on the live vault before this existed: 111 originSessionId, 57
// modified, 42 tags, 42 timestamp and 38 title values dropped on a single
// reconcile, none of which are in the store or anywhere else.
//
// Raw lines rather than parsed-and-reserialised values: the goal is to hand
// back exactly what was there, block lists included.
function unmanagedFrontmatter(contents: string): string {
  const kept = readFrontmatter(contents).entries.filter((e) => !MANAGED_FRONTMATTER_KEYS.has(e.key));
  return kept.length ? `${kept.map((e) => e.text).join("\n")}\n` : "";
}

// The single serializer for a mirror file's frontmatter (argus#465). Every
// write — memory_remember's and the reconciler's — composes through here, so a
// file one of them wrote reads back and re-emits to the same bytes: managed
// keys in this fixed order, then carried keys in the order the file had them.
//
// `description` is free text, so it is quoted when plain YAML would be invalid
// (argus#819). `existingDescription` is the raw value the file already carries:
// when it spells the same text, a quoted spelling is kept byte for byte (a
// rewrite in another quoting style is churn), and a plain one is re-emitted
// through the quoting rule, which repairs an invalid plain value in passing.
function composeFrontmatter(fields: {
  name: string;
  description: string;
  existingDescription?: string | null;
  type: MemoryType;
  topics?: readonly string[];
  appliesTo?: readonly string[];
  status?: string | null;
  staleAfter?: string | null;
  supersededBy?: string | null;
  supersededAt?: string | null;
  carried: string;
}): string {
  const existing = fields.existingDescription ?? null;
  const description =
    existing !== null && existing !== fields.description && unquoteYamlScalar(existing) === fields.description
      ? existing
      : quoteYamlScalarIfNeeded(fields.description);
  return (
    `---\nname: ${fields.name}\ndescription: ${description}\ntype: ${fields.type}\n` +
    `${topicsBlock(fields.topics)}${appliesToBlock(fields.appliesTo)}` +
    `${fields.status ? `status: ${fields.status}\n` : ""}` +
    `${fields.staleAfter ? `stale_after: ${quoteYamlScalarIfNeeded(fields.staleAfter)}\n` : ""}` +
    `${fields.supersededBy ? `superseded_by: ${quoteYamlScalarIfNeeded(fields.supersededBy)}\n` : ""}` +
    `${fields.supersededAt ? `superseded_at: ${quoteYamlScalarIfNeeded(fields.supersededAt)}\n` : ""}` +
    `${fields.carried}---\n\n`
  );
}

// Whether two mirror files say the same thing: identical body, and the same
// frontmatter keys with the same raw values in whatever order. A file that
// differs from what the mirror would write only in key order is left alone —
// rewriting it publishes bytes no replica holds, for no change in meaning.
function semanticallyEqual(a: string, b: string): boolean {
  const [left, right] = [readFrontmatter(a), readFrontmatter(b)];
  if (left.body !== right.body) return false;
  const canonical = (entries: readonly { text: string }[]) =>
    entries
      .map((e) => e.text)
      .sort()
      .join("\n");
  return canonical(left.entries) === canonical(right.entries);
}

// Where this memory's page already lives, when that is NOT the derived path.
//
// argus#380. The filename comes from the store key, and keys have drifted:
// `example-page-any` derives example_legacy_page_any.md while its
// mirror is on disk as example_legacy_page.md, carrying the store key as
// its frontmatter `name` from an older naming rule. Deriving alone writes a
// second, near-identical file, and the original is then never updated again.
//
// TWO names are tried, and the second is what makes this stable rather than a
// one-run reprieve. A write sets `name` to the DERIVED name, so after the first
// rescue the legacy key no longer matches — without also matching the derived
// name, the duplicate would simply appear one run later.
//
// Type is checked, not just the name: a reference page named like a pattern
// key is a different memory, and writing one into the other would silently
// merge two entries.
//
// Ambiguity falls back to the derived path. Picking one of several claimants at
// random could write a memory over an unrelated page; ADR-006 refuses deletions
// on the same reasoning, and a write is safe to place at the derived name.
async function resolveExistingPage(
  type: MemoryType,
  key: string,
  derivedName: string
): Promise<string | null> {
  // Returns the derived path rather than null when a page is already there: an
  // existing page is always written in place.
  for (const dir of memoryReadDirs(vaultPath())) {
    const derivedPath = path.join(dir, `${derivedName}.md`);
    if (await readFile(derivedPath, "utf8").catch(() => null)) return derivedPath;
  }

  for (const candidate of derivedName === key ? [derivedName] : [derivedName, key]) {
    const hits = await findPagesNamed(candidate).catch(() => []);
    const typed: string[] = [];
    for (const hit of hits) {
      const contents = await readFile(hit, "utf8").catch(() => null);
      if (contents !== null && readFrontmatter(contents).scalar("type") === type) typed.push(hit);
    }
    if (typed.length === 1) return typed[0];
  }
  return null;
}

// Frontmatter is excluded from the ADR-006 content hash (hashMemoryBody runs
// over the body below it), so adding this field to an existing file's
// frontmatter cannot turn that file into a deletion refusal.
// A block list for the same reasons as appliesToBlock: the form Obsidian reads
// back as a real list property, and absent topics emit no key at all.
function topicsBlock(topics?: readonly string[]): string {
  if (!topics?.length) return "";
  return `topics:\n${topics.map((topic) => `  - ${topic}`).join("\n")}\n`;
}

function appliesToBlock(appliesTo?: readonly string[]): string {
  if (!appliesTo?.length) return "";
  return `applies_to:\n${appliesTo.map((scope) => `  - ${scope}`).join("\n")}\n`;
}


// ---------------------------------------------------------------------------
// Write-time size check (context#360)
//
// The vault lint blocks a MEMORY/ page over 5 KB, and a memory_remember or a
// reconciler write lands on main with no PR to catch it. A page that would
// exceed the cap is written as a summary ending in a `Full page:`
// pointer, and the full body is archived as ARCHIVE/memory/<same file name>
// with `superseded_by:` naming the memory: exactly what context#358 did by
// hand to the 12 pages that were already over. Truncating keeps every byte the
// caller sent, where refusing would drop the write. The store row is untouched,
// so recall still returns the full body.
// ---------------------------------------------------------------------------

function archivePointer(fileName: string): string {
  return `Full page: \`${CAIRN_ARCHIVE_MEMORY_SUBDIR}/${fileName}\``;
}

function archiveFilePath(fileName: string): string {
  return path.join(vaultPath(), CAIRN_ARCHIVE_MEMORY_SUBDIR, fileName);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

// `content` cut to at most `maxBytes`: whole paragraphs when it can, whole
// lines when one paragraph is longer than the budget, a character boundary when
// even one line is. A fenced block cut in half is dropped back to before its
// opening fence, so the summary never leaves one open.
function summarise(content: string, maxBytes: number): string {
  const text = content.trim();
  if (utf8Bytes(text) <= maxBytes) return text;
  // A multi-byte character cut in half decodes to U+FFFD at the very end.
  let cut = Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes)).toString("utf8").replace(/\uFFFD+$/, "");
  const paragraph = cut.lastIndexOf("\n\n");
  const line = cut.lastIndexOf("\n");
  if (paragraph > 0) cut = cut.slice(0, paragraph);
  else if (line > 0) cut = cut.slice(0, line);
  cut = cut.trimEnd();
  const fences = [...cut.matchAll(/^```/gm)];
  if (fences.length % 2 === 1) {
    const before = cut.slice(0, fences[fences.length - 1].index).trimEnd();
    cut = before.length > 0 ? before : `${cut}\n\`\`\``;
  }
  return cut;
}

// The body that stands for a mirror page in the ADR-006 hash checks. A page
// shortened by the size check ends in its `Full page:` pointer, and the store
// recorded the hash of the FULL body, which lives in the archive. A pointer with
// no archive behind it is just a page that ends in that line.
async function mirroredBody(pageContents: string, fileName: string): Promise<string> {
  const body = readFrontmatter(pageContents).body;
  if (!body.trimEnd().endsWith(archivePointer(fileName))) return body;
  const archived = await readFile(archiveFilePath(fileName), "utf8").catch(() => null);
  return archived === null ? body : readFrontmatter(archived).body;
}

function composeArchivePage(fields: { stem: string; description: string; type: MemoryType; content: string }): string {
  return (
    `---\nname: ${fields.stem}_full\ndescription: ${quoteYamlScalarIfNeeded(fields.description)}\n` +
    `type: ${fields.type}\nsuperseded_by: ${fields.stem}\n---\n\n${fields.content.trim()}\n`
  );
}

// Whether an archive file is this memory's own (so a write may replace or drop
// it): it names the memory in `superseded_by:`.
function isArchiveOf(archiveContents: string | null, stem: string): archiveContents is string {
  return archiveContents !== null && readFrontmatter(archiveContents).scalar("superseded_by") === stem;
}

// How long one git command may run (memory-mcp#23). Network commands are the ones that can
// hang for good (credentials with no terminal, a stalled connection); the rest touch only the
// local repository. Each is also capped by what is left of the write's budget (mirrorPhases).
const GIT_NETWORK_TIMEOUT_MS = 60_000;
const GIT_LOCAL_TIMEOUT_MS = 120_000;
// Cleanup runs after the write is decided, so it is bounded on its own, not by the budget.
const GIT_CLEANUP_TIMEOUT_MS = 30_000;
const GIT_NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "clone", "ls-remote"]);

async function runGit(cwd: string, args: string[], opts: { budgeted?: boolean } = {}): Promise<string> {
  const cap = GIT_NETWORK_COMMANDS.has(args[0]) ? GIT_NETWORK_TIMEOUT_MS : GIT_LOCAL_TIMEOUT_MS;
  const what = `git ${args[0]}`;
  const timeoutMs = opts.budgeted === false ? Math.min(cap, GIT_CLEANUP_TIMEOUT_MS) : boundMs(what, cap);
  const { stdout } = await runBounded("git", args, { cwd, timeoutMs, what });
  return stdout;
}

async function git(args: string[]): Promise<void> {
  await runGit(vaultPath(), args);
}

// When the vault last committed to `filePath`, in ms, or null if it never has.
// Committer time, without --follow: a rename into place is the commit that
// counts, since filing a page is the vault's most recent word on it.
async function lastCommitTime(filePath: string): Promise<number | null> {
  const { stdout } = await execFileAsync(
    "git",
    ["log", "-1", "--format=%cI", "--", path.relative(vaultPath(), filePath)],
    { cwd: vaultPath() }
  );
  const ms = Date.parse(stdout.trim());
  return Number.isNaN(ms) ? null : ms;
}

// Whether `name` exists under the vault's git dir. `--git-path` rather than a
// hard-coded `.git/`, so a vault that is itself a worktree resolves correctly.
async function gitPathExists(name: string): Promise<boolean> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--git-path", name], { cwd: vaultPath() });
  return stat(path.resolve(vaultPath(), stdout.trim())).then(
    () => true,
    () => false
  );
}

// Why the vault is in no state to take a commit, or null when it is.
//
// argus#429: a failed `git pull --rebase` left the vault mid-rebase on a detached
// HEAD, and the next reconciler run committed 488 writes there. On a named
// branch a commit is still reachable and can be merged later; on a detached
// HEAD it is reachable from nothing, and mid-rebase or mid-merge it also mixes
// the mirror into an operation someone else has to finish.
//
// In-progress operations are checked before the detached HEAD because a rebase
// detaches HEAD itself, and the report should name the cause, not the symptom.
export async function unsafeVaultState(): Promise<string | null> {
  if ((await gitPathExists("rebase-merge")) || (await gitPathExists("rebase-apply"))) {
    return "rebase in progress";
  }
  if (await gitPathExists("MERGE_HEAD")) return "merge in progress";
  if (await gitPathExists("CHERRY_PICK_HEAD")) return "cherry-pick in progress";
  if (await gitPathExists("REVERT_HEAD")) return "revert in progress";
  const onBranch = await execFileAsync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: vaultPath() }).then(
    () => true,
    () => false
  );
  return onBranch ? null : "detached HEAD";
}

async function currentBranch(): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: vaultPath(),
  });
  return stdout.trim();
}

// Mirror files with uncommitted local changes. The mirror write path always
// commits what it writes, so anything dirty in the working tree was put there
// by something else — a hand edit, or a Syncthing replica landing a change from
// another machine. ADR-005 requires the reconciler not to clobber such an edit
// silently, and this is the only honest signal available: the store cannot tell
// "stale because the row changed" from "edited by a human" on its own.
//
// One git call per run, not per file.
export async function locallyModifiedMirrorFiles(): Promise<Set<string>> {
  try {
    // The live vault, even mid-publish: a scratch worktree is always clean, and
    // the edits worth protecting are the ones people and Syncthing made here.
    const { stdout } = await execFileAsync("git", ["status", "--porcelain", "--", CAIRN_MEMORY_SUBDIR], {
      cwd: liveVaultPath(),
    });
    const names = new Set<string>();
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      // "XY <path>", or "XY <old> -> <new>" for a rename.
      const raw = line.slice(3).trim();
      const target = raw.includes(" -> ") ? raw.slice(raw.lastIndexOf(" -> ") + 4) : raw;
      names.add(path.basename(target.replace(/^"|"$/g, "")));
    }
    return names;
  } catch {
    // A vault that isn't a git checkout yet has no local edits to protect.
    return new Set();
  }
}

async function hasStagedChanges(): Promise<boolean> {
  try {
    await git(["diff", "--cached", "--quiet"]);
    return false; // exit 0 — no differences
  } catch {
    return true; // non-zero exit — differences are staged
  }
}

// Stages the memory directories, commits once, and pushes behind the branch guard.
// Exported so the reconciler can batch many mirror writes behind a single
// commit (ADR-005 decision 4) instead of committing once per memory.
//
// `committed` reports what git actually did, not what the caller expected: a
// concurrent writer touching the same vault can leave this a no-op, and a
// caller inferring "I changed bytes, so a commit happened" would report a
// commit that never existed.
export interface CommitResult {
  committed: boolean;
  // Set when the commit landed somewhere other than main and was therefore
  // not pushed.
  warning?: string;
  // Set when the pre-push check failed and the gate repaired the topic hubs in
  // this commit (memory-mcp#5). The commit WAS pushed; this says it carries more
  // than the write.
  gateNote?: string;
  // Set when the commit hook refused one or more staged memory files. Nothing was
  // committed; the caller holds these files back and commits again.
  refused?: CommitRefusal[];
}

// A staged memory file the commit hook refused, found by running the hook on that file alone.
export interface CommitRefusal {
  // Vault-relative, forward-slash path of the refused file.
  path: string;
  // The rule id the hook's output names, or "unknown". Never the matched text.
  rule: string;
}

export interface CommitOptions {
  // Vault-relative paths kept out of this commit, unstaged after `git add -A`.
  holdBack?: ReadonlySet<string>;
}

export async function commitContextMirror(message: string, options: CommitOptions = {}): Promise<CommitResult> {
  if (publishRoots.getStore() !== undefined) return publishCommit(message, options.holdBack ?? new Set());

  // Checked before staging, so a refusal leaves the index exactly as it was.
  const unsafe = await unsafeVaultState();
  if (unsafe) {
    return {
      committed: false,
      warning:
        `cairn vault has a ${unsafe} — the mirror was written to disk but NOT committed. ` +
        `Supabase holds the authoritative copy; finish or abort the git operation, then ` +
        `the next write or reconciler run commits it.`,
    };
  }

  await stageMirrorPaths();
  if (!(await hasStagedChanges())) return { committed: false };

  // Resolve the branch BEFORE committing. `git push origin main` pushes the
  // local `main` ref, not HEAD — so on any other branch the commit landed
  // there and the push was a silent no-op that still exited 0, leaving the
  // memory absent from main with nothing reporting it. Worse, the catch-path
  // `git pull --rebase origin main` would rebase the checked-out feature
  // branch onto origin/main, rewriting commits that have nothing to do with
  // this write.
  const branch = await currentBranch();
  await git(["commit", "-m", message]);

  if (branch !== "main") {
    return {
      committed: true,
      warning:
        `cairn vault is on branch "${branch}", not main — the mirror was committed ` +
        `there and NOT pushed. Supabase holds the authoritative copy; merge or ` +
        `cherry-pick that commit to bring the mirror onto main.`,
    };
  }

  try {
    await git(["push", "origin", "main"]);
  } catch {
    await pullRebaseOrAbort();
    await git(["push", "origin", "main"]);
  }
  return { committed: true };
}

// Files under MEMORY/, root MEMORY.md and the reconciler's marker. The marker is staged with the run that writes it (ADR-006):
// the files→store reindex may only absence-delete a row the marker shows was
// already processed, and a marker left untracked is one CI cannot read.
// Existence-checked rather than error-swallowed: `git add` has no
// --ignore-unmatch, and a blanket catch here would hide a real staging
// failure. A reconciler run that only advances the marker legitimately has no
// MEMORY/ to stage, and a plain memory_remember legitimately has no marker.
//
// Plain `add` on the pathspec, so a deleted memory file is staged as a
// removal — `--ignore-removal` would silently leave forgets uncommitted.
// Widening this list is not optional and not cosmetic: a file written outside
// every staged pathspec is created on disk and then never committed, which
// context#150 identified as more dangerous than deleting it outright — the
// memory looks written, and is gone at the next checkout.
async function stageMirrorPaths(): Promise<void> {
  for (const target of [
    CAIRN_INDEX_FILE,
    CAIRN_MEMORY_SUBDIR,
    CAIRN_RECONCILE_STATE_FILE,
  ]) {
    const exists = await stat(path.join(vaultPath(), target)).then(
      () => true,
      () => false
    );
    if (exists) await git(["add", "--", target]);
  }
  // A forgotten oversize memory's archive may be the last file in its folder,
  // so the folder is gone and only the index still knows about the removal.
  const archive = CAIRN_ARCHIVE_MEMORY_SUBDIR;
  const onDisk = await stat(path.join(vaultPath(), archive)).then(
    () => true,
    () => false
  );
  const { stdout: tracked } = await execFileAsync("git", ["ls-files", "--", archive], { cwd: vaultPath() });
  if (onDisk || tracked.trim() !== "") await git(["add", "-A", "--", archive]);
}

function gitErrorText(err: unknown): string {
  const stderr = (err as { stderr?: string }).stderr;
  return (stderr && stderr.trim()) || (err instanceof Error ? err.message : String(err));
}

// The commit half of publish-then-reveal, run inside the scratch worktree. The
// worktree sits on a detached HEAD, so there is no branch to guard: the commit
// is pushed straight to main. A push that loses a race is rebased here, in a
// tree nobody else can see, so a conflict costs a thrown error and a discarded
// worktree rather than a live vault left mid-rebase (argus#429).
//
// Staging is `add -A`, not the pathspec list above: the scratch tree starts
// clean, so every change in it is this write's own. The list could not see a
// memory whose page the filing agent had moved outside MEMORY/, and deleting
// one left the removal on disk but never committed.
//
// Gated (memory-mcp#5): the vault's own check runs on the commit before each push attempt,
// and again after a rebase, since the replayed commit is a different tree from the one the
// first run passed. A red commit is auto-repaired once, then held and never pushed
// (mirrorGate.ts). The in-place path above has no caller outside tests; every writer runs here.
async function publishCommit(message: string, holdBack: ReadonlySet<string>): Promise<CommitResult> {
  const staged = await phase("commit", async (): Promise<CommitResult | null> => {
    await git(["add", "-A"]);
    await restoreHeldPaths(holdBack);
    if (!(await hasStagedChanges())) return { committed: false };
    try {
      await git(["commit", "-q", "-m", message]);
    } catch (err) {
      const refused = await findCommitHookRefusals(await stagedMemoryPaths());
      if (refused.length === 0) throw err;
      return { committed: false, refused };
    }
    return null;
  });
  if (staged) return staged;
  // The commits this write could have put on origin: the one just made, and its replay after a rebase.
  const candidates = [(await runGit(vaultPath(), ["rev-parse", "HEAD"])).trim()];
  const notes: string[] = [];
  try {
    await pushWithRetry(candidates, notes);
  } catch (err) {
    // memory-mcp#21: the answer comes from where the commit is now, not from the step that gave up
    // (a push killed on a timeout, a connection dropped after the remote took the ref).
    const landed = await settleAgainstOrigin(candidates);
    if (landed.state === "landed") {
      notes.push(`the ${stepOf(err)} step reported "${firstLine(err)}", but origin/main already holds the mirror commit`);
      return { committed: true, gateNote: notes.join("; ") };
    }
    throw withOriginState(err, landed);
  }
  const result: CommitResult = { committed: true };
  if (notes.length > 0) result.gateNote = notes.join("; ");
  return result;
}

// The memory files staged for the commit, vault-relative: the pages and their archives. Only these
// can be held back: a refused marker or index means the batch as a whole is refused, as before.
async function stagedMemoryPaths(): Promise<string[]> {
  const listed = await runGit(vaultPath(), ["diff", "--cached", "--name-only"]);
  const prefixes = [`${CAIRN_MEMORY_SUBDIR}/`, `${CAIRN_ARCHIVE_MEMORY_SUBDIR}/`];
  return listed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => prefixes.some((prefix) => line.startsWith(prefix)));
}

// A held path must leave the scratch tree exactly as HEAD has it. A modified or new file left
// there dirties the tree, so the rebase after a lost push race refuses to run, and the vault's
// repair would commit it anyway.
async function restoreHeldPaths(paths: ReadonlySet<string>): Promise<void> {
  for (const relative of paths) {
    await git(["reset", "-q", "--", relative]);
    const inHead = (await runGit(vaultPath(), ["ls-tree", "--name-only", "HEAD", "--", relative])).trim() !== "";
    if (inHead) await git(["checkout", "-q", "HEAD", "--", relative]);
    else await rm(path.join(vaultPath(), relative), { force: true });
  }
}

// Matches the rule id a hook prints, e.g. "rule: pii-email" or "RuleID=pii-email". The
// output is redacted, so the id is the only part kept.
const HOOK_RULE_PATTERN = /\b(?:rule[ _-]?id|rule)\s*[:=]\s*([A-Za-z0-9_.-]+)/i;

// Runs the commit hook against the index as it stands. Resolves to the rule id when the
// hook refuses, or null when it passes. A git without `hook run` is an error, not a refusal:
// reading it as a refusal would hold every file.
async function runCommitHook(): Promise<{ rule: string } | null> {
  try {
    await execFileAsync("git", ["hook", "run", "--ignore-missing", "pre-commit"], {
      cwd: vaultPath(),
      timeout: GIT_LOCAL_TIMEOUT_MS,
    });
    return null;
  } catch (err) {
    const output = `${(err as { stdout?: string }).stdout ?? ""}\n${(err as { stderr?: string }).stderr ?? ""}`;
    // A refusal exits with a status. A timeout, a signal or a git without `hook run` does not,
    // and reading any of those as a refusal would hold every file.
    if (typeof (err as { code?: unknown }).code !== "number" || /is not a git command/.test(output)) throw err;
    return { rule: HOOK_RULE_PATTERN.exec(output)?.[1] ?? "unknown" };
  }
}

// Finds which staged files the commit hook refuses, by staging each one alone and running
// the hook on it. Leaves every candidate unstaged, so the caller re-stages and commits again.
// A hook that refuses with nothing staged is broken, not refusing a page: no file is blamed.
async function findCommitHookRefusals(candidates: string[]): Promise<CommitRefusal[]> {
  if (candidates.length === 0) return [];
  await git(["reset", "-q", "--", ...candidates]);
  if ((await runCommitHook()) !== null) return [];
  const refusals: CommitRefusal[] = [];
  for (const file of candidates) {
    await git(["add", "--", file]);
    const verdict = await runCommitHook();
    await git(["reset", "-q", "--", file]);
    if (verdict) refusals.push({ path: file, rule: verdict.rule });
  }
  return refusals;
}

// A push that lost the race to another writer: origin has commits this tree's base does not.
// The client says so when origin had already moved at the start of the push; when it moves while the
// push is being received, the server says it instead, as a ref it could not lock (memory-mcp#164).
// Anything else — a policy hook refusing the ref, credentials, a bad refspec — is not retried.
const PUSH_RACE_PATTERN = /non-fast-forward|fetch first|stale info|cannot lock ref [^\n]*but expected|incorrect old value provided/i;

// Writers no longer take turns on the lock while they publish (memory-mcp#148), so losing this
// race is the normal case rather than the exception: the reconciler's batch and a
// memory_remember can both be pushing. Each loss is replayed onto the winner and retried.
const MAX_PUSH_ATTEMPTS = 5;

function isPushRace(err: unknown): boolean {
  return PUSH_RACE_PATTERN.test(gitErrorText(err));
}

async function pushWithRetry(candidates: string[], notes: string[]): Promise<void> {
  const gate = (): Promise<void> =>
    phase("gate", async () => {
      const { note } = await gateCommit(vaultPath());
      if (note && !notes.includes(note)) notes.push(note);
    });
  const push = (): Promise<void> => phase("push", () => git(["push", "-q", "origin", "HEAD:refs/heads/main"]));

  await gate();
  for (let attempt = 1; ; attempt += 1) {
    try {
      await push();
      return;
    } catch (err) {
      // A push that hung is not retried: the next attempt would wait the same way.
      if (err instanceof MirrorTimeoutError) throw err;
      // A refusal that is not a lost race would be refused again, unchanged.
      if (!isPushRace(err)) {
        throw inPhase("push", new Error(`could not push the mirror commit: ${gitErrorText(err)}`));
      }
      if (attempt >= MAX_PUSH_ATTEMPTS) {
        throw inPhase(
          "push",
          new Error(`could not push the mirror commit after ${attempt} attempts: ${gitErrorText(err)}`)
        );
      }
    }
    // Another writer pushed first; replay this write's commit onto theirs and retry. The fetch moves
    // origin/main and reads every worktree's HEAD, so it takes its turn on the lock (memory-mcp#164).
    await phase("refetch", () => withVaultLock(() => fetchWithRetry(() => git(["fetch", "-q", "origin", "main"])), lockOptions({ holder: "mirror refetch" })));
    try {
      await phase("rebase", () => git(["rebase", "-q", "origin/main"]));
    } catch (err) {
      await git(["rebase", "--abort"]).catch(() => undefined);
      if (err instanceof MirrorTimeoutError) throw err;
      throw inPhase("rebase", new MirrorRebaseError(`could not rebase the mirror commit onto origin/main: ${gitErrorText(err)}`));
    }
    candidates.push((await runGit(vaultPath(), ["rev-parse", "HEAD"])).trim());
    // The replayed commit is a different tree, so it is checked again before it is pushed.
    await gate();
  }
}

// The replay of this write's commit onto another writer's push conflicted (memory-mcp#28). Nothing
// reached origin, so the whole write can be redone from a fresh origin/main; see redoOnRebaseConflict.
export class MirrorRebaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorRebaseError";
  }
}

// Runs a whole mirror write (fetch, scratch tree, stage, hubs, commit, gate, push) and, when its
// push lost a race whose replay conflicted, runs it once more. The second run starts from the
// origin/main the winner pushed, so it stages against their page rather than replaying onto it:
// a page they added with the same body stages as no change and counts as published, and one with
// other bytes is rewritten cleanly. A second conflict is returned as the error.
async function redoOnRebaseConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof MirrorRebaseError)) throw err;
    return run();
  }
}

function stepOf(err: unknown): string {
  return phaseOf(err) ?? "publish";
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

type OriginState = { state: "landed" } | { state: "absent" } | { state: "unknown"; reason: string };

// Whether any of `candidates` is reachable from origin/main. Runs after the write's budget may be
// gone, so it is bounded on its own, like cleanup. A fetch that cannot answer is "unknown", never "absent".
async function settleAgainstOrigin(candidates: string[]): Promise<OriginState> {
  try {
    await runGit(vaultPath(), ["fetch", "-q", "origin", "main"], { budgeted: false });
  } catch (err) {
    return { state: "unknown", reason: gitErrorText(err) };
  }
  for (const sha of candidates) {
    const reachable = await runGit(vaultPath(), ["merge-base", "--is-ancestor", sha, "origin/main"], { budgeted: false }).then(
      () => true,
      () => false
    );
    if (reachable) return { state: "landed" };
  }
  return { state: "absent" };
}

function withOriginState(err: unknown, origin: OriginState): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  const tail =
    origin.state === "absent"
      ? "the mirror commit is not on origin/main; the store holds the memory and the reconciler mirrors it again on its next run"
      : `could not check origin/main to see whether the commit landed (${origin.state === "unknown" ? origin.reason : ""})`;
  const message = `${stepOf(err)} step failed: ${base.message} — ${tail}`;
  if (base instanceof MirrorTimeoutError) return new MirrorTimeoutError(message);
  return base instanceof MirrorRebaseError ? inPhase("rebase", new MirrorRebaseError(message)) : new Error(message);
}

async function liveGit(args: string[], opts: { budgeted?: boolean } = {}): Promise<string> {
  return runGit(liveVaultPath(), args, opts);
}

// GitHub sometimes rejects a valid, agent-less key for a few minutes
// ("Permission denied (publickey)") and WSL2 loses DNS right after a boot. Both
// pass on their own, and both hit every ssh user on the machine at once
// (argus#1092), so a fetch that matches is retried rather than failing the run.
// "Repository not found" and anything else is not retried.
const TRANSIENT_FETCH_PATTERN =
  /Permission denied \(publickey\)|Could not resolve hostname|Temporary failure in name resolution|Connection (?:timed out|reset by peer|closed by remote host)/i;

// Another writer's push moves the local origin/main without the lock, so a fetch can find it changed
// under its own update (memory-mcp#164). The ref is already newer: run it again at once.
const TRACKING_REF_RACE_PATTERN = /cannot lock ref 'refs\/remotes\/origin\/main'[^\n]*but expected/i;

export function isTransientFetchError(err: unknown): boolean {
  const text = gitErrorText(err);
  return TRANSIENT_FETCH_PATTERN.test(text) || TRACKING_REF_RACE_PATTERN.test(text);
}

const FETCH_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

export async function fetchWithRetry(
  run: () => Promise<unknown>,
  opts: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {}
): Promise<void> {
  const delays = opts.delaysMs ?? FETCH_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run();
      return;
    } catch (err) {
      if (attempt >= delays.length || !isTransientFetchError(err)) throw err;
      await sleep(TRACKING_REF_RACE_PATTERN.test(gitErrorText(err)) ? 0 : delays[attempt]);
    }
  }
}

async function liveIsAncestor(ancestor: string, descendant: string): Promise<boolean> {
  return liveGit(["merge-base", "--is-ancestor", ancestor, descendant]).then(
    () => true,
    (err) => {
      // A timeout is not an answer: reading it as "not an ancestor" would report a diverged vault.
      if (err instanceof MirrorTimeoutError) throw err;
      return false;
    }
  );
}

// Where the scratch worktree starts. Normally origin/main. When the live vault
// is on main and holds commits origin has not seen yet, it starts there
// instead, so they are published with this write — as the old in-place
// `git push origin main` did — rather than left to diverge from it.
async function scratchBase(): Promise<string> {
  if ((await unsafeVaultState()) !== null || (await currentBranch()) !== "main") return "origin/main";
  return (await liveIsAncestor("origin/main", "HEAD")) ? (await liveGit(["rev-parse", "HEAD"])).trim() : "origin/main";
}

// Where argus-config's absorb helper lives. It is the one definition of the
// "absorb synced files before fast-forwarding" step, shared with kb-sync, the
// filing agent and homelab's kb-git-sync (argus#447). KB_ABSORB_LIB
// overrides the path.
const ABSORB_TIMEOUT_MS = 60_000;

// The config repo is being renamed argus-config -> config (argus-config#1401): the deploy copy is
// ~/repos/config once it exists, else ~/repos/argus-config.
export function absorbHelperPath(): string {
  if (process.env.KB_ABSORB_LIB) return process.env.KB_ABSORB_LIB;
  const repos = path.join(os.homedir(), "repos");
  const renamed = path.join(repos, "config", "hooks", "kb-absorb-lib.sh");
  return existsSync(renamed) ? renamed : path.join(repos, "argus-config", "hooks", "kb-absorb-lib.sh");
}

// Runs the shared helper on the live vault. Returns a note when it could not run
// (missing, or it failed), so a fast-forward that then fails can say why; a
// helper that cannot run never throws, because the write is already published.
async function absorbSyncedFiles(): Promise<string | undefined> {
  const helper = absorbHelperPath();
  const present = await stat(helper).then(
    (s) => s.isFile(),
    () => false
  );
  if (!present) return `absorb helper not found at ${helper}`;
  try {
    await runBounded("bash", [helper, "absorb", liveVaultPath(), "origin/main"], {
      timeoutMs: boundMs("the absorb helper", ABSORB_TIMEOUT_MS),
      what: "the absorb helper",
    });
    return undefined;
  } catch (err) {
    return `absorb helper failed: ${gitErrorText(err)}`;
  }
}

// The reveal half: bring the live vault up to origin/main now that the write is
// published. Syncthing will usually have delivered other machines' pushed
// files here ahead of git — new files untracked, changed ones dirty — and git
// refuses to fast-forward over either even when the bytes are identical. The
// shared absorb helper stages every such file first, since an index entry that
// already matches the target is not a local change a fast-forward can lose.
// Anything that differs from origin stays unstaged and still blocks.
//
// A reveal that cannot happen is a warning, never an error: the write is
// already on origin and in the store, and the next sync brings the vault up.
async function revealLiveVault(): Promise<string | undefined> {
  const unsafe = await unsafeVaultState();
  if (unsafe) return `published to origin/main, but the live vault has a ${unsafe} and was not updated`;
  const branch = await currentBranch();
  if (branch !== "main") {
    return `published to origin/main, but the live vault is on branch "${branch}" and was not updated`;
  }
  if (!(await liveIsAncestor("HEAD", "origin/main"))) {
    // Only ahead: the live vault already holds all of origin/main, plus local
    // commits kb-sync has yet to push. A write that committed published them
    // (scratchBase); a run that committed nothing left them for kb-sync.
    // Either way there is nothing to reveal (argus#589).
    if (await liveIsAncestor("origin/main", "HEAD")) return undefined;
    return "published to origin/main, but the live vault has diverged from it and was not updated";
  }

  const absorbNote = await absorbSyncedFiles();

  try {
    await liveGit(["merge", "--ff-only", "-q", "origin/main"]);
    return undefined;
  } catch (err) {
    const text = gitErrorText(err);
    // git lists the files it refused to overwrite one per line, tab-indented.
    const blocking = text
      .split("\n")
      .filter((line) => line.startsWith("\t"))
      .map((line) => line.trim());
    const why = blocking.length > 0
      ? `published to origin/main, but local files block the live vault's fast-forward: ${blocking.join(", ")}`
      : `published to origin/main, but the live vault could not fast-forward: ${text}`;
    return absorbNote ? `${why} (${absorbNote})` : why;
  }
}

// Inside a budget (memory-mcp#23) the lock may take only its share of it, so a writer stuck
// behind a slow holder still answers before the caller gives up, with time left to write.
function lockOptions(opts: { lockWaitSeconds?: number; holder?: string }): { waitSeconds: number; holder?: string } {
  const shareSeconds = (remainingMs() / 1000) * MIRROR_LOCK_SHARE;
  return {
    waitSeconds: Math.max(0, Math.min(opts.lockWaitSeconds ?? MIRROR_LOCK_WAIT_SECONDS, shareSeconds)),
    holder: opts.holder,
  };
}

// Publish, then reveal (argus#437, #438). Runs `fn` — which stages mirror files
// and calls commitContextMirror — inside a scratch worktree, pushes from there,
// and only then fast-forwards the live vault.
//
// Why: Syncthing replicates the live working tree between machines within
// seconds, git only when something fetches. Writing into the live tree first
// let Syncthing ship bytes that were not yet on origin — or never would be,
// when the push failed — and every other machine's fast-forward then refused
// over them. Written this way,
// anything Syncthing can see is already on origin.
//
// The machine-wide kb git lock (context#209) is what keeps the other git
// writers of this vault — kb-sync, the auto-commit hook, the homelab runners,
// another session's memory-mcp — out of the live checkout. It is held for the two
// steps that actually touch it, not for the write (memory-mcp#148):
//
//   1. the fetch the scratch base comes from, and the worktree entry itself;
//   2. removing that entry again, and the reveal that fast-forwards the live tree.
//
// Everything in between happens in a scratch worktree no other writer can see,
// and only appends to the shared object database. The one exception is the fetch
// after a lost push race, which takes the lock for itself (memory-mcp#164). Holding the lock over it made
// every write wait for every other write's file work, vault check and push: a
// memory_remember queued behind a reconciler batch spent its whole 55 s lock
// share waiting and then failed, so the memory reached the store and never the
// vault. Anything that loses the push race is now replayed onto the winner
// (pushWithRetry) instead of being excluded in the first place.
//
// `lockWaitSeconds` is how long to wait for another holder before throwing; it
// bounds each of the two waits, and inside a budget the second one is cut to what
// is left.
export async function withPublishedVault<T>(
  fn: () => Promise<T>,
  opts: { lockWaitSeconds?: number; holder?: string } = {}
): Promise<{ value: T; revealWarning?: string }> {
  const lockOpts = () => lockOptions(opts);
  const lockPhase = startPhase("lock-wait");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "context-publish-"));
  try {
    await withVaultLock(
      async () => {
        await phase("fetch", () => fetchWithRetry(() => liveGit(["fetch", "-q", "origin", "main"])));
        await phase("worktree", async () => {
          const base = await scratchBase();
          await liveGit(["worktree", "add", "-q", "--detach", scratch, base]);
        });
      },
      { ...lockOpts(), onAcquire: () => lockPhase.end("ok") }
    );
  } catch (err) {
    // No worktree entry was created (or git cleaned up after its own failure), so the
    // directory is the only thing to drop. An entry left behind is prunable by the next writer.
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  } finally {
    lockPhase.end("failed");
  }

  // Unlocked: the write itself, in the tree the first window just gave it.
  let value: T | undefined;
  let writeError: { err: unknown } | undefined;
  try {
    value = await publishRoots.run(scratch, fn);
  } catch (err) {
    writeError = { err };
  }

  // The second window. Both halves are the live vault's, and the cleanup is not optional:
  // a scratch tree left behind is a worktree git still lists.
  let revealWarning: string | undefined;
  try {
    revealWarning = await withVaultLock(async () => {
      await phase("cleanup", () => removeScratchWorktree(scratch));
      if (writeError) return undefined;
      // The write is published by now, so a reveal that cannot finish (out of time, a hung
      // git) is a warning about the live checkout, never a failure of the write.
      return phase("reveal", () => revealLiveVault()).catch(
        (err: unknown) =>
          `published to origin/main, but the live vault update did not finish: ${err instanceof Error ? err.message : String(err)}`
      );
    }, lockOpts());
  } catch (err) {
    // The lock could not be taken. The directory is this write's own, so it can go without
    // it; the worktree entry it leaves is prunable, and the next writer prunes.
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    if (!writeError) {
      revealWarning = `published to origin/main, but the live vault update did not run: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (writeError) throw writeError.err;
  return revealWarning ? { value: value as T, revealWarning } : { value: value as T };
}

// Removes the scratch worktree and the directory behind it. A worktree that will not
// remove cleanly is pruned once its directory is gone, so the rm is what guarantees
// nothing is left behind.
async function removeScratchWorktree(scratch: string): Promise<void> {
  await liveGit(["worktree", "remove", "--force", scratch], { budgeted: false }).catch(() => undefined);
  await rm(scratch, { recursive: true, force: true });
  await liveGit(["worktree", "prune"], { budgeted: false }).catch(() => undefined);
}


// `git pull --rebase origin main`, and on failure never leave the rebase
// half-done (argus#429). A stopped rebase detaches HEAD, and every later writer
// would then commit onto it. Aborting puts main back where it was, with the
// mirror commit intact and merely unpushed, which the next push retries.
async function pullRebaseOrAbort(): Promise<void> {
  try {
    await git(["pull", "--rebase", "origin", "main"]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!(await gitPathExists("rebase-merge")) && !(await gitPathExists("rebase-apply"))) {
      throw new Error(`git pull --rebase origin main failed before rebasing: ${reason}`);
    }
    try {
      await git(["rebase", "--abort"]);
    } catch (abortErr) {
      const abortReason = abortErr instanceof Error ? abortErr.message : String(abortErr);
      throw new Error(
        `git pull --rebase origin main failed (${reason}) and git rebase --abort also failed ` +
          `(${abortReason}) — the cairn vault is mid-rebase and needs a hand`
      );
    }
    throw new Error(
      `git pull --rebase origin main failed and the rebase was aborted — main is back on the ` +
        `local mirror commit, which is committed but NOT pushed: ${reason}`
    );
  }
}

// ---------------------------------------------------------------------------
// Staged (batchable) mirror operations
//
// The exported writeContextMirror/deleteContextMirror below each take the lock
// and commit once, which is exactly right for a single memory_remember. The
// store→files reconciler needs the same filesystem work for many memories
// behind ONE lock and ONE commit (ADR-005 decision 4), so the filesystem half
// is split out here and both callers compose it. There is no second
// implementation of the slug mapping, the lockfile or the
// branch guard — only one caller-visible difference in when they commit.
// ---------------------------------------------------------------------------

export interface StagedWrite {
  filePath: string;
  expected: string;
  // Whether the staging actually altered bytes on disk. False means the mirror
  // was already in step with the store, so this row contributes nothing to the
  // commit — this is what stops the reconciler re-writing files it has already
  // reconciled, and what keeps its "written" count honest.
  changed: boolean;
  // Set when the write was declined because the file carried an uncommitted
  // local edit. The store keeps its version either way; the edit exists in one
  // place only and would be gone for good. See ADR-005's consequences.
  conflicted?: boolean;
  // Narrows `conflicted`: the refusal was because the file's body no longer
  // hashes to what the store recorded, rather than because it had uncommitted
  // changes (argus#379). Reported separately so the warning can say which,
  // since the two need different resolutions.
  diverged?: boolean;
  // On a diverged refusal, the hash of the body actually on disk, so the
  // caller can say which side differs (argus#484).
  onDiskBodyHash?: string;
  // Set when the size check applied (context#360): the page at `filePath` is a
  // summary, and the full body is (or, when `expected` is null, was removed
  // from) the archive file at `filePath`.
  archive?: { filePath: string; expected: string | null; relativePath: string };
  // The topics whose hubs this write changes (argus#1053): every topic of a new
  // page, and both sides of an update that moved the page between topics. Unset
  // when the write left the topics alone, so nothing needs regenerating.
  hubTopics?: string[];
}

export interface StagedDelete {
  filePath: string;
  existed: boolean;
  // Set when nothing was removed and the caller must not treat this as done.
  // "ambiguous": more than one page claims this memory's `name`, so deleting
  // either could destroy the wrong one. "hash-mismatch": the body no longer
  // hashes to what the store recorded, so something outside the sanctioned
  // write path edited it. Both leave every file on disk untouched (ADR-006).
  // "name-mismatch": a page sits at the derived path but claims another
  // memory's `name`, so it belongs to a different key that slugs the same way.
  // "touched-after-tombstone": the vault committed to the page after the store
  // was told to forget it, so the forget was issued against a vault state that
  // no longer stands (argus#720).
  // "not-a-memory": an untyped tombstone named a page whose own `type` is not
  // a memory type, so it is not a memory page at all (argus#762).
  refused?: "ambiguous" | "hash-mismatch" | "name-mismatch" | "touched-after-tombstone" | "not-a-memory";
  // The pages that claimed the name, for reporting an ambiguous refusal.
  candidates?: string[];
  // The archived full page removed along with an oversize memory (context#360).
  archivePath?: string;
}

// Writes the memory page (ADR-009). Does NOT take the lock and does NOT commit —
// callers own both.
export async function stageMirrorWrite(opts: {
  type: MemoryType;
  key: string;
  content: string;
  description?: string;
  // The topics this memory belongs to (ADR-009): free-form slugs, validated by
  // the tool layer and written to `topics:` (an update that omits them keeps the
  // page's own).
  topics?: readonly string[];
  // Scopes this memory applies to (argus#268) — validated by the tool layer,
  // written verbatim here. Omit to emit no `applies_to` key at all.
  appliesTo?: readonly string[];
  status?: string | null;
  staleAfter?: string | null;
  supersededBy?: string | null;
  supersededAt?: string | null;
  // Mirror file names carrying uncommitted local edits. A write targeting one
  // of these is declined rather than applied.
  protectedFiles?: ReadonlySet<string>;
  // The body hash the store last recorded for this memory (argus#379). When
  // given, an existing file whose body does not hash to this has diverged since
  // the store last saw it, and the write is declined rather than applied.
  expectedBodyHash?: string | null;
  // The body hash this file last carried while in step with the store
  // (argus#484). A file still hashing to it is a stale mirror of an earlier
  // store version — a mirror write that never landed — not a hand edit, so the
  // divergence guard lets the write through. The store's own hash is of the
  // CURRENT body, so without this every body update not already on disk read
  // as diverged.
  lastMirroredBodyHash?: string | null;
  // Keep what the existing file already says where this caller has nothing
  // better (argus#379): its `description`, and every frontmatter key the
  // mirror does not manage. For the reconciler, which composes a file from a
  // store row that holds neither.
  preserveExistingFrontmatter?: boolean;
  // What an earlier write of this page carried, for a caller whose store lacks it (#184).
  // Used only where the page itself has no value: a page on disk keeps its own.
  fallback?: HeldPageFallback;
}): Promise<StagedWrite> {
  const {
    type,
    key,
    content,
    appliesTo,
    status,
    staleAfter,
    supersededBy,
    supersededAt,
    protectedFiles,
    expectedBodyHash,
    lastMirroredBodyHash,
    preserveExistingFrontmatter = false,
  } = opts;
  const requestedTopics = normalizeTopics(opts.topics);

  const fileName = fileNameFor(type, key);
  const name = fileName.replace(/\.md$/, "");
  // An existing page is written in place; a new one goes where it will live.
  const existingPath = await resolveExistingPage(type, key, name);
  const filePath = existingPath ?? path.join(memoryDir(vaultPath()), fileName);

  // Read before composing: both the description carried over from the existing
  // frontmatter and the divergence check below need what is already on disk.
  const before = await readFile(filePath, "utf8").catch(() => null);
  // Only the single-line form of `description` is carried — the only one the
  // mirror writes. A folded or block scalar would need a YAML parser to read
  // back, and guessing risks carrying a fragment as the whole.
  const beforeFrontmatter = before === null ? null : readFrontmatter(before);

  // scalar() keeps quotes, so everything downstream of here works on the text,
  // and composeFrontmatter re-quotes it.
  const existingDescription = beforeFrontmatter?.scalar("description") ?? null;
  const description =
    opts.description?.trim() ||
    (preserveExistingFrontmatter && existingDescription !== null ? unquoteYamlScalar(existingDescription) : null) ||
    opts.fallback?.description?.trim() ||
    deriveDescription(content) ||
    key;

  const carried = preserveExistingFrontmatter && before !== null ? unmanagedFrontmatter(before) : "";
  // Flat, not a nested `metadata:` block — Obsidian renders nested properties
  // poorly, and real OKF puts `type` at the top level anyway (context#161).
  // The page's own topics, falling back to the single `topic:` scalar older pages
  // carry: the move to `topics:` must not drop what a page already says.
  const ownTopics = beforeFrontmatter
    ? beforeFrontmatter.list("topics").length > 0
      ? beforeFrontmatter.list("topics")
      : normalizeTopics(beforeFrontmatter.scalar("topic"))
    : [];
  // Every page carries at least one topic (the lint requires it), so a writer
  // with none of its own — the reconciler, a remember that omits it — falls back
  // to the shared slug.
  const fallbackTopics = normalizeTopics(opts.fallback?.topics);
  const keptTopics =
    requestedTopics.length > 0
      ? requestedTopics
      : ownTopics.length > 0
        ? ownTopics
        : fallbackTopics.length > 0
          ? fallbackTopics
          : [CAIRN_FALLBACK_TOPIC];
  // The file actually written, not the derived name: a page resolved by
  // frontmatter `name` keeps its own filename (argus#431).
  const writtenName = path.basename(filePath);
  const frontmatter = composeFrontmatter({ name, description, existingDescription, type, topics: keptTopics, appliesTo, status, staleAfter, supersededBy, supersededAt, carried });
  let composed = `${frontmatter}${content.trim()}\n`;

  // memory-mcp#119: keep links from pushing a fitting memory over the 5 KB cap.
  // If the body itself fits under 5 KB and only the ## Links section tipped it
  // over, drop optional related links before falling back to archiving.
  const isMemoryPage = path.dirname(filePath) === memoryDir(vaultPath());
  if (isMemoryPage && utf8Bytes(composed) > CAIRN_MEMORY_MAX_BYTES) {
    const trimmed = trimLinksForMirrorCap(content.trim(), utf8Bytes(frontmatter), CAIRN_MEMORY_MAX_BYTES);
    if (trimmed !== null) composed = `${frontmatter}${trimmed}\n`;
  }

  // The size check (context#360), for a page that lives in MEMORY/.
  const stem = writtenName.replace(/\.md$/, "");
  const archiveTarget = archiveFilePath(writtenName);
  const archiveBefore = await readFile(archiveTarget, "utf8").catch(() => null);
  const oversize = isMemoryPage && utf8Bytes(composed) > CAIRN_MEMORY_MAX_BYTES;
  const archiveRelative = `${CAIRN_ARCHIVE_MEMORY_SUBDIR}/${writtenName}`;
  let archive: StagedWrite["archive"];
  if (oversize) {
    const pointer = archivePointer(writtenName);
    const tail = `\n\n${pointer}\n`;
    // A summary already on disk for this same full body is kept, so a curated
    // one (context#358's) is not replaced by a mechanical cut on a resync.
    const archivedAlready = isArchiveOf(archiveBefore, stem) && readFrontmatter(archiveBefore).body.trim() === content.trim();
    const curated =
      archivedAlready && before !== null && readFrontmatter(before).body.trimEnd().endsWith(pointer)
        ? `${frontmatter}${readFrontmatter(before).body.trim()}\n`
        : null;
    composed =
      curated !== null && utf8Bytes(curated) <= CAIRN_MEMORY_MAX_BYTES
        ? curated
        : `${frontmatter}${summarise(content, CAIRN_MEMORY_MAX_BYTES - utf8Bytes(frontmatter) - utf8Bytes(tail))}${tail}`;
    archive = {
      filePath: archiveTarget,
      expected: archivedAlready ? archiveBefore : composeArchivePage({ stem, description, type, content }),
      relativePath: archiveRelative,
    };
  } else if (isArchiveOf(archiveBefore, stem)) {
    // The memory fits again. The archive goes only when the body being written
    // is the full text it holds. A condensed body that fits (vault maintenance
    // condenses the store row and the page) leaves the archive as the only full
    // copy, so it stays (179).
    const archivedBody = readFrontmatter(archiveBefore).body.trim();
    archive =
      archivedBody === content.trim()
        ? { filePath: archiveTarget, expected: null, relativePath: archiveRelative }
        : { filePath: archiveTarget, expected: archiveBefore, relativePath: archiveRelative };
  }

  // Same meaning in a different key order is no change: keep the bytes on disk.
  const expected = before !== null && semanticallyEqual(before, composed) ? before : composed;

  await mkdir(path.dirname(filePath), { recursive: true });

  // Refuse rather than overwrite. The store's copy is authoritative and
  // durable, so declining loses nothing there; an uncommitted local edit exists
  // in exactly one place and overwriting destroys it permanently. Preserve the
  // irreplaceable side and report the conflict for a human to resolve — the
  // files→store sync is the path that carries a hand edit the other way.
  if (before !== null && before !== expected && protectedFiles?.has(writtenName)) {
    return { filePath, expected: before, changed: false, conflicted: true };
  }

  // The same protection, for an edit that has already been COMMITTED (argus#379).
  //
  // protectedFiles is `git status`, so it sees uncommitted work and nothing
  // else. In a vault with an auto-commit hook running constantly, that is the
  // rarer case — a hand edit is committed within minutes and from then on is
  // indistinguishable from a file the store wrote. Measured: a first
  // reconciler run over this vault would have rewritten 40 files, and
  // example_legacy_page.md would have lost three paragraphs that
  // existed nowhere else.
  //
  // The row's recorded hash is what makes this decidable. It is the body the
  // store last saw; if the file no longer hashes to it, the file moved on
  // independently and only a human knows which version is wanted.
  if (before !== null && before !== expected && expectedBodyHash) {
    const onDiskHash = await hashMemoryBody(await mirroredBody(before, writtenName));
    if (onDiskHash !== expectedBodyHash && onDiskHash !== lastMirroredBodyHash) {
      return {
        filePath,
        expected: before,
        changed: false,
        conflicted: true,
        diverged: true,
        onDiskBodyHash: onDiskHash,
      };
    }
  }

  let changed = before !== expected;
  if (changed) await writeFile(filePath, expected, "utf8");
  if (archive) {
    if (archive.expected === null) {
      if (archiveBefore !== null) {
        await rm(archive.filePath, { force: true });
        changed = true;
      }
    } else if (archiveBefore !== archive.expected) {
      await mkdir(path.dirname(archive.filePath), { recursive: true });
      await writeFile(archive.filePath, archive.expected, "utf8");
      changed = true;
    }
  }

  // A page written in place with the topics it had changes no hub (argus#1053).
  const hubTopics =
    changed && (before === null || !sameSet(ownTopics, keptTopics)) ? [...new Set([...ownTopics, ...keptTopics])] : [];

  const staged: StagedWrite = { filePath, expected, changed };
  if (archive) staged.archive = archive;
  if (hubTopics.length > 0) staged.hubTopics = hubTopics;
  return staged;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

// The topic hub step may re-tag the page just staged: a hub the write tips over its cap is split,
// and the split moves memories into a new sub-hub by rewriting their `topics:` (memory-mcp#28). That is
// the vault's own rewrite, committed and pushed with the write, so what the page now holds is what
// the write should be checked against. Adopted only when the page differs from what was staged in
// its `topics:` alone: any other difference is still a failed write.
export async function adoptHubRetags(staged: StagedWrite): Promise<void> {
  const onDisk = await readFile(staged.filePath, "utf8").catch(() => null);
  if (onDisk === null || onDisk === staged.expected) return;
  const [now, wrote] = [readFrontmatter(onDisk), readFrontmatter(staged.expected)];
  const outsideTopics = (entries: readonly { key: string; text: string }[]) =>
    entries
      .filter((entry) => entry.key !== "topics" && entry.key !== "topic")
      .map((entry) => entry.text)
      .sort()
      .join("\n");
  if (now.body === wrote.body && outsideTopics(now.entries) === outsideTopics(wrote.entries)) staged.expected = onDisk;
}

// Don't trust "nothing threw" as proof the mirror landed — a concurrent writer
// touching the same vault (another session, a manual edit, a Syncthing sync)
// can leave the commit a silent no-op. Read back the actual on-disk state
// before reporting success. See argus-context#5.
export async function verifyStagedWrite(staged: StagedWrite): Promise<string | null> {
  const onDisk = await readFile(staged.filePath, "utf8").catch(() => null);
  if (onDisk !== staged.expected) {
    return `verification failed: ${staged.filePath} does not contain the expected content after write`;
  }
  if (staged.archive) {
    const archived = await readFile(staged.archive.filePath, "utf8").catch(() => null);
    if (archived !== staged.archive.expected) {
      return `verification failed: ${staged.archive.filePath} does not hold the expected archived page after write`;
    }
  }
  return null;
}

// Every tracked page whose frontmatter `name` is exactly `name`.
//
// The store has no path column, and a filing agent may move a page, so a
// memory's location is not derivable from its key. `name` is: the mirror writes it as `<type>_<slug>`
// and it survives the file being moved. ADR-006 makes it the lookup key.
//
// `git grep` over the index rather than a filesystem walk, for two reasons.
// It is gitignore-respecting by construction, which matters concretely: 101
// Syncthing backups under .stversions/ carry memory types and would otherwise
// report as matches (context#154). And it is one process rather than a read of
// every page in a 1,800-file vault.
export async function findPagesNamed(name: string): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("git", ["grep", "-l", "-F", `name: ${name}`, "--", "*.md"], {
      cwd: vaultPath(),
    }));
  } catch (err) {
    // git grep exits 1 for "no matches", which execFile surfaces as a throw.
    if ((err as { code?: number }).code === 1) return [];
    throw err;
  }

  const hits: string[] = [];
  for (const rel of stdout.split("\n")) {
    if (!rel.trim()) continue;
    const absolute = path.join(vaultPath(), rel.trim());
    const contents = await readFile(absolute, "utf8").catch(() => null);
    if (contents === null) continue;
    // git grep matched the string anywhere in the file; only a real frontmatter
    // `name:` line counts, or a page merely quoting another page's name would
    // masquerade as it.
    if (readFrontmatter(contents).scalar("name") === name) hits.push(absolute);
  }
  return hits;
}

// Removes a memory's page, resolving the page by `name`.
// Does NOT take the lock and does NOT commit — callers own both.
//
// `expectedHash` is the reconciler's guard (ADR-006). When supplied, the page
// is deleted only if its body still hashes to it; anything else means a writer
// outside the sanctioned path touched the file, and destroying that edit
// unattended is the failure ADR-005's consequences warned about. Stdio's
// memory_forget passes nothing: it is a deliberate synchronous act by someone
// who is present, and it is not the unattended path the guard exists for.
//
// `lastMirroredBodyHash` is the write path's argus#484 allowance, applied to
// deletion (argus#559): the body hash this file last carried while in step with
// the store. The tombstone's hash is of the FINAL body, so a forget that lands
// before that body was ever mirrored meets an earlier version — stale, not
// edited — and would otherwise be refused.
//
// A null `type` is an untyped tombstone (ADR-006 amendment, argus#762). There
// is no `<type>_<slug>` to derive, so the page is the one whose `name` is the
// key itself — the name the files→store sync keyed the row by — with no slug
// fallback. Its own frontmatter `type` must be a memory type.
export async function stageMirrorDelete(opts: {
  type: MemoryType | null;
  key: string;
  expectedHash?: string | null;
  lastMirroredBodyHash?: string | null;
  // The tombstone's `deleted_at`. When given, a page the vault last committed
  // after that instant is refused rather than deleted (argus#720).
  deletedAt?: string;
}): Promise<StagedDelete> {
  const { type, key, expectedHash, lastMirroredBodyHash, deletedAt } = opts;
  const fileName = type === null ? `${key}.md` : fileNameFor(type, key);
  const name = fileName.replace(/\.md$/, "");
  const derivedPath = path.join(memoryDir(vaultPath()), fileName);

  // The derived name first, then the store key itself — the same two names the
  // write path's resolveExistingPage tries (argus#380). Pages migrated before
  // the mirror wrote `<type>_<slug>` carry the store key as their `name`
  // (project_sample_server.md held `name: project-sample-server`). Looking only
  // for the derived name found nothing, skipped the delete, and verification
  // then met the untouched file at the derived path (argus#376).
  let matches = await findPagesNamed(name);
  if (matches.length === 0 && type !== null && key !== name) matches = await findPagesNamed(key);

  if (matches.length === 0) {
    // Nothing claims this memory, but a page may still sit at its derived path
    // under another name. That is someone else's page — the slug is lossy, so
    // two keys can derive one file — and deleting it is the wrong-file failure
    // in argus#376's comments. Refuse rather than report it as already gone.
    let occupantPath = derivedPath;
    let occupant: string | null = null;
    for (const dir of memoryReadDirs(vaultPath())) {
      occupantPath = path.join(dir, fileName);
      occupant = await readFile(occupantPath, "utf8").catch(() => null);
      if (occupant !== null) break;
    }
    if (occupant !== null) {
      return {
        filePath: occupantPath,
        existed: true,
        refused: "name-mismatch",
      };
    }
    // Zero matches is the tombstone already being satisfied, not a fault. It is
    // the ordinary case rather than an edge case: a stdio forget deletes the
    // file synchronously, so the reconciler meets that row with no file every
    // time.
    return { filePath: derivedPath, existed: false };
  }

  if (matches.length > 1) {
    return {
      filePath: matches[0],
      existed: true,
      refused: "ambiguous",
      candidates: matches,
    };
  }

  const filePath = matches[0];
  const contents = await readFile(filePath, "utf8").catch(() => null);

  if (type === null) {
    const pageType = contents === null ? null : readFrontmatter(contents).scalar("type");
    if (!(MEMORY_TYPE_VALUES as readonly (string | null)[]).includes(pageType)) {
      return { filePath, existed: true, refused: "not-a-memory" };
    }
  }

  if (expectedHash !== undefined) {
    // A row with no recorded hash is a refusal, not a match — a memory written
    // before the column existed cannot be deleted unattended until it is next
    // written through a sanctioned path (ADR-006).
    const actual = contents === null ? null : await hashMemoryBody(await mirroredBody(contents, path.basename(filePath)));
    const inStep = actual === expectedHash || (!!lastMirroredBodyHash && actual === lastMirroredBodyHash);
    if (expectedHash === null || !inStep) {
      return { filePath, existed: true, refused: "hash-mismatch" };
    }
  }

  // argus#720: a forget is a judgement about the vault as it stood when it was
  // made. A writer that could not see a staging folder tombstoned seven pages;
  // the filing agent then moved them into the memory directory, and this deleted
  // them 8 minutes later. A page committed after its tombstone has moved on since the
  // forget, so only a human (or a fresh forget) can say it should still go.
  // A page with no commit at all is no evidence either way, and is refused too.
  if (deletedAt !== undefined) {
    const lastCommitMs = await lastCommitTime(filePath);
    const tombstoneMs = Date.parse(deletedAt);
    if (lastCommitMs === null || Number.isNaN(tombstoneMs) || lastCommitMs > tombstoneMs) {
      return { filePath, existed: true, refused: "touched-after-tombstone" };
    }
  }

  const existed = await stat(filePath).then(
    () => true,
    () => false
  );
  await rm(filePath, { force: true });

  // An oversize memory's archived full page goes with it (context#360). Only
  // an archive that names this memory is ours to remove.
  const archiveTarget = archiveFilePath(path.basename(filePath));
  const archived = await readFile(archiveTarget, "utf8").catch(() => null);
  const archivePath = isArchiveOf(archived, path.basename(filePath).replace(/\.md$/, "")) ? archiveTarget : undefined;
  if (archivePath) await rm(archivePath, { force: true });

  const deleted: StagedDelete = { filePath, existed };
  if (archivePath) deleted.archivePath = archivePath;
  return deleted;
}

export async function verifyStagedDelete(staged: StagedDelete): Promise<string | null> {
  const stillExists = await stat(staged.filePath).then(
    () => true,
    () => false
  );
  if (stillExists) return `verification failed: ${staged.filePath} still exists after delete`;
  if (staged.archivePath && (await stat(staged.archivePath).then(() => true, () => false))) {
    return `verification failed: ${staged.archivePath} still exists after delete`;
  }

  return null;
}

// Commits the pre-push gate held in the live vault (memory-mcp#5), newest first. Never throws:
// the reconciler reads this for its heartbeat, which must not fail a run.
export async function heldMirrorCommits(): Promise<HeldCommit[]> {
  return listHeldCommits(liveVaultPath()).catch(() => []);
}

// What a held commit carried for one page: the description and topics the store has no
// column for (#184). Read from the newest held commit that carries the file.
export interface HeldPageFallback {
  description?: string;
  topics?: string[];
}

export async function heldPageFallbacks(): Promise<Map<string, HeldPageFallback>> {
  const fallbacks = new Map<string, HeldPageFallback>();
  const commits = await heldMirrorCommits();
  const memoryRel = path.relative(liveVaultPath(), memoryDir(liveVaultPath()));
  for (const { commit } of commits) {
    const listed = await liveGit(["ls-tree", "-r", "--name-only", commit, "--", memoryRel]).catch(() => "");
    for (const file of listed.split("\n").filter((entry) => entry.endsWith(".md"))) {
      const fileName = path.basename(file);
      if (fallbacks.has(fileName)) continue;
      const contents = await liveGit(["show", `${commit}:${file}`]).catch(() => null);
      if (contents === null) continue;
      const frontmatter = readFrontmatter(contents);
      const description = frontmatter.scalar("description");
      const topics = frontmatter.list("topics");
      const fallback: HeldPageFallback = {};
      // A description the mirror derived from the body restores nothing the store lacks, and
      // would carry the held body's first line back in, including the text the gate refused.
      const written = description === null ? null : unquoteYamlScalar(description);
      if (written !== null && written !== deriveDescription(frontmatter.body)) fallback.description = written;
      if (topics.length > 0) fallback.topics = topics;
      fallbacks.set(fileName, fallback);
    }
  }
  return fallbacks;
}

// A run that mirrors the store cleanly supersedes every held commit: the store holds
// what they carried, and the vault now matches it.
export async function clearHeldMirrorCommits(): Promise<void> {
  await clearHeldCommits(liveVaultPath()).catch(() => undefined);
}

// The memory file this (type, key) pair mirrors to. Re-exported so the
// reconciler can build the set of file names the store expects to exist.
export { mirrorFileNameFor };

export async function writeContextMirror(opts: {
  type: MemoryType;
  key: string;
  content: string;
  description?: string;
  // Topic slugs the memory belongs to (ADR-009). Omit to keep the page's own.
  topics?: readonly string[];
  // Scopes this memory applies to (argus#268), emitted into the frontmatter.
  appliesTo?: readonly string[];
  status?: string | null;
  staleAfter?: string | null;
  supersededBy?: string | null;
  supersededAt?: string | null;
  // Why an existing memory changed (context#214). Goes in the commit body,
  // never the file: git is this memory's history (context#205).
  reason?: string;
  // Override of MIRROR_LOCK_WAIT_SECONDS, for tests.
  lockWaitSeconds?: number;
  // Override of MIRROR_DEADLINE_SECONDS, for tests.
  deadlineSeconds?: number;
}): Promise<MirrorResult> {
  const { type, key, reason, lockWaitSeconds, deadlineSeconds, ...rest } = opts;
  try {
    const { value, revealWarning } = await withMirrorBudget(deadlineSeconds ?? MIRROR_DEADLINE_SECONDS, () => redoOnRebaseConflict(() => withPublishedVault(async (): Promise<MirrorResult> => {
      const staged = await phase("stage", () => stageMirrorWrite({ type, key, ...rest }));
      // The hubs go in this commit, so the memory is reachable the moment it lands (argus#1053).
      const hubs = staged.hubTopics ? await phase("hubs", () => regenerateTopicHubs(vaultPath(), staged.hubTopics ?? [])) : {};
      await adoptHubRetags(staged);
      const subject = `memory: ${type}/${key} via memory_remember`;
      const { warning: commitWarning, gateNote } = await commitContextMirror(reason ? `${subject}\n\nreason: ${reason}` : subject);
      // A rebase onto another writer's hub split can replay cleanly and still leave their `topics:` on the
      // page (memory-mcp#112). The page on disk is then what was pushed, so adopt it the same way.
      await adoptHubRetags(staged);
      const failure = await verifyStagedWrite(staged);
      if (failure) return { ok: false, error: failure };
      const written: Extract<MirrorResult, { ok: true }> = { ok: true };
      if (commitWarning) written.warning = commitWarning;
      if (hubs.warning) written.hubWarning = hubs.warning;
      if (gateNote) written.gateNote = gateNote;
      if (staged.archive?.expected != null) written.archived = staged.archive.relativePath;
      return written;
    }, { lockWaitSeconds, holder: "mirror write" })));
    return withRevealWarning(value, revealWarning);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteContextMirror(opts: {
  type: MemoryType;
  key: string;
  // The forgotten row's content_hash, when it has one (argus#376). Stdio passes
  // it so a page that does not hold this row's body — another key's page under
  // a colliding slug, or one edited outside the write path — is refused rather
  // than destroyed. Omitted for a row with no recorded hash, which would
  // otherwise be refused outright (ADR-006 treats null as a refusal).
  expectedHash?: string;
  // Override of MIRROR_LOCK_WAIT_SECONDS, for tests.
  lockWaitSeconds?: number;
  // Override of MIRROR_DEADLINE_SECONDS, for tests.
  deadlineSeconds?: number;
}): Promise<MirrorResult> {
  const { type, key, expectedHash, lockWaitSeconds, deadlineSeconds } = opts;
  try {
    const { value, revealWarning } = await withMirrorBudget(deadlineSeconds ?? MIRROR_DEADLINE_SECONDS, () => redoOnRebaseConflict(() => withPublishedVault(
      async (): Promise<{ result: MirrorResult; removed?: string[] }> => {
        const staged = await phase("stage", () => stageMirrorDelete({ type, key, expectedHash }));
        if (staged.refused) return { result: { ok: false, error: refusalText(staged, type, key) } };
        // Verified BEFORE the commit, unlike a write: this runs in the scratch
        // worktree, which nothing else touches, and checking first means a
        // failure publishes nothing. A "failed" forget must leave origin as it
        // was, or the caller keeps a store row whose page is already gone.
        const failure = await verifyStagedDelete(staged);
        if (failure) return { result: { ok: false, error: failure } };
        const { warning } = await commitContextMirror(`memory: forget ${type}/${key} via memory_forget`);
        const removed = staged.existed ? [path.relative(vaultPath(), staged.filePath)] : [];
        return { result: warning ? { ok: true, warning } : { ok: true }, removed };
      },
      { lockWaitSeconds, holder: "mirror delete" }
    )));
    // Verification above ran in the scratch worktree, which is what origin now
    // holds. The live vault is a separate checkout: confirm the reveal really
    // removed the page there too, rather than reporting "written" over a file
    // the caller can still open (argus#376).
    const lingering: string[] = [];
    for (const rel of value.removed ?? []) {
      const present = await stat(path.join(liveVaultPath(), rel)).then(
        () => true,
        () => false
      );
      if (present) lingering.push(rel);
    }
    const liveWarning =
      revealWarning ??
      (lingering.length > 0
        ? `published to origin/main, but the live vault still has ${lingering.join(", ")}`
        : undefined);
    return withRevealWarning(value.result, liveWarning);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function refusalText(staged: StagedDelete, type: MemoryType, key: string): string {
  switch (staged.refused) {
    case "ambiguous":
      return `refusing to delete: ${staged.candidates?.length ?? 0} pages claim the name for ${type}/${key} — ${(staged.candidates ?? []).join(", ")}`;
    case "name-mismatch":
      return `refusing to delete: ${staged.filePath} claims a different memory's name, not ${type}/${key} — two keys derive this file name`;
    default:
      return `refusing to delete: ${staged.filePath} does not hold the body the store recorded for ${type}/${key} — it was edited outside memory_remember or belongs to another key`;
  }
}

function withRevealWarning(result: MirrorResult, revealWarning?: string): MirrorResult {
  if (!result.ok || !revealWarning) return result;
  return { ...result, revealWarning };
}
