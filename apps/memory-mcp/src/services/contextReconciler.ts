// Store→files reconciler — the third write leg of ADR-005.
//
// ADR-002 scoped the cairn disk mirror to the stdio transport, on the sound
// reasoning that a CF Worker has no filesystem and no git binary. That was the
// whole story while stdio was the only client. It no longer is: apps/vault-agent
// writes memory over HTTP to the Worker with no local process in the path, and
// it extracts facts automatically, so it writes unattended and at volume. Those
// rows land in the authoritative store and nowhere else — no mirror file, no
// commit — invisible to every file-based reader.
//
// This module reads rows the store has accumulated since it last ran and hands
// them to contextMirror.ts's staging functions, so the slug mapping, the
// create-exclusive lockfile and the branch guard are the ones
// already in production rather than a second implementation. Its one structural
// difference from a memory_remember is that the whole batch goes behind a single
// lock and produces a single commit (ADR-005 decision 4) — automatic extraction
// can produce many rows in a short window, and a commit per memory would turn
// that into commit spam against the vault.
//
// Stdio/WSL2-only, for the same reason contextMirror.ts is: never import this
// from src/worker.ts.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CAIRN_DEFAULT_SOURCE_TAG,
  CAIRN_RECONCILE_BOOKKEEPING_MAX_AGE_MS,
  CAIRN_RECONCILE_HEARTBEAT_FILE,
  CAIRN_RECONCILE_STATE_FILE,
  CAIRN_RECONCILE_STORE_LIMIT,
  CAIRN_SOURCE_TAG_PREFIX,
  RECONCILE_LOCK_WAIT_SECONDS,
} from "../constants.js";
import type { HeldCommit } from "./mirrorGate.js";
import type { CommitRefusal, StagedDelete, StagedWrite } from "./contextMirror.js";
import {
  clearHeldMirrorCommits,
  commitContextMirror,
  contextMemoryDir,
  contextVaultPath,
  heldMirrorCommits,
  heldPageFallbacks,
  locallyModifiedMirrorFiles,
  mirrorFileNameFor,
  stageMirrorDelete,
  stageMirrorWrite,
  unsafeVaultState,
  verifyStagedDelete,
  adoptHubRetags,
  verifyStagedWrite,
  withPublishedVault,
} from "./contextMirror.js";
import { hashMemoryBody } from "../utils/contentHash.js";
import { memoryNameResolver } from "../utils/memoryGraph.js";
import type { Memory, MemoryLifecycle, MemoryType, TombstonedMemory } from "../types.js";
import { markdownFileRefs, markdownLinkHref, wikilinkRefs, type LinkRef } from "../utils/wikilinks.js";
import { vaultHrefCandidates, vaultLinkTargets } from "./vaultLinkTargets.js";
import { extractPendingLinks, replacePendingLinks } from "../utils/memoryLinks.js";
import { createVaultSourceResolver } from "./vaultSourcePages.js";

// Only the two store methods the reconciler needs. Narrower than MemoryService
// on purpose: it reads rows and stamps provenance, and must not be able to
// search, list-by-tag or delete.
export interface ReconcilerStore {
  getAllMemories(limit?: number): Promise<Memory[]>;
  stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null>;
  // Tombstones are what authorise a deletion. ADR-006: a row's absence never
  // does, because a store defect would then cascade into vault-wide file loss.
  getTombstonedMemories(since: string | null, limit?: number): Promise<TombstonedMemory[]>;
  // Optional: used to persist pending GitHub URL / session id -> vault page link
  // upgrades (memory-mcp#119) so store content_hash stays in sync with disk.
  upsertMemory?(
    key: string,
    content: string,
    tags: string[],
    type?: MemoryType,
    appliesTo?: string[],
    topics?: string[],
    lifecycle?: MemoryLifecycle
  ): Promise<Memory>;
}

export type ReconcileResult =
  | {
      ok: true;
      // Rows considered this run (typed rows at or after the marker).
      scanned: number;
      // Rows whose mirror actually changed on disk.
      written: number;
      // Orphaned mirror files removed.
      deleted: number;
      // Rows given a default `source:` tag.
      stamped: number;
      // Mirror files left untouched because they carried an uncommitted local
      // edit. The store still holds its version of each; a human decides which
      // wins. Never silently empty — every entry is surfaced in `warning` too.
      conflicts: string[];
      // Mirror files left untouched because their body no longer hashes to what
      // the store recorded — edited in the vault after the store last saw them
      // (argus#379). Separate from `conflicts` because the resolutions differ:
      // an uncommitted edit is usually in-flight work, a diverged file is a
      // deliberate change the store never received.
      diverged: string[];
      // Everything refused this run, writes and deletions alike, each with a
      // reason a human can act on. Deletions: the page was ambiguous, or its
      // body no longer hashes to what the store recorded (ADR-006). Writes: the
      // `conflicts` and `diverged` files above (argus#484). All of them are
      // recorded in the marker.
      refused: ReconcileConflict[];
      // Every refusal still unresolved after this run, including ones first
      // seen on an earlier run — what the marker and the heartbeat carry.
      outstanding: ReconcileConflict[];
      committed: boolean;
      warning?: string;
      lastUpdatedAt: string | null;
    }
  | { ok: false; error: string };

// Durable last-run marker, tracked in the vault and committed with the run that
// writes it (ADR-006). It answers two questions, not one:
//
//   - where this reconciler got to, so a run picks up where the last stopped;
//   - which rows the files→store reindex may absence-delete. A row awaiting its
//     first reconciler run is a row whose file is legitimately absent, and
//     without `reconciledKeys` the reindex would delete it. That is the
//     handshake context#160 identified as missing between the two legs.
//
// `conflicts` carries rows whose deletion or write was refused, so an
// unresolved disagreement between the store and disk is inspectable without a
// second state file. A refused WRITE is also the reconciler's retry set
// (argus#484): the cursor moves on regardless, so a refusal recorded nowhere
// else was a row never looked at again, and the vault kept a stale mirror with
// no end date. Each such key is re-examined every run until it reconciles.
//
// `mirroredBodyHashes` is, per key, the body hash the file last carried while
// in step with the store. The store's `content_hash` is of the CURRENT body
// only, so on its own it cannot tell a hand edit from a mirror write that
// never landed; this can (argus#484).
//
// Every field here is shared position, so the marker only changes when a run
// has something to commit. When to run it last is per-machine health and lives
// in the heartbeat instead (argus#429).
interface ReconcileState {
  lastUpdatedAt: string | null;
  lastDeletedAt: string | null;
  reconciledKeys: string[];
  conflicts: ReconcileConflict[];
  mirroredBodyHashes: Record<string, string>;
  // Set once untyped tombstones behind `lastDeletedAt` have been looked at
  // (argus#762). Every build before that skipped them, so a marker without it
  // has a deletion cursor already past tombstones nothing ever examined.
  untypedTombstonesRescanned: boolean;
}

// Refusals of a write, as opposed to a deletion. These are the retry set.
// "dangling-link" (memory-mcp#120) is a page whose markdown link names nothing: retried until the
// link is fixed. "wikilink" (Cairn rename phase 5) is a page still carrying the old `[[link]]`
// form: retried until it is rewritten as a markdown link.
const WRITE_REFUSALS: ReadonlySet<ReconcileConflict["reason"]> = new Set([
  "diverged",
  "uncommitted",
  "dangling-link",
  "wikilink",
  "commit-refused",
]);

export interface ReconcileConflict {
  key: string;
  // Deletions: "ambiguous" | "hash-mismatch" | "name-mismatch" (ADR-006),
  // "touched-after-tombstone" (argus#720), and for an untyped tombstone
  // "not-a-memory" (argus#762) and, only when the store listing may be truncated,
  // "name-claimed" (a live claimant settles instead, argus#879).
  // Writes: "diverged" (edited in the vault after the store last saw it) and
  // "uncommitted" (an uncommitted local edit) — argus#484. "dangling-link" (memory-mcp#120): a
  // markdown link in the body names no page, so the page is held out of the commit.
  // "wikilink" (Cairn rename phase 5): the body still carries the old form, so the page is held.
  reason:
    | "ambiguous"
    | "hash-mismatch"
    | "name-mismatch"
    | "touched-after-tombstone"
    | "not-a-memory"
    | "name-claimed"
    | "diverged"
    | "uncommitted"
    | "dangling-link"
    | "wikilink"
    | "commit-refused"
    | "commit-refused-delete";
  detail: string;
  seenAt: string;
}

// Vault-relative, so the marker is a tracked file the reindex and CI can read
// (ADR-006). It used to resolve against the home directory, which put it in
// ~/.claude — reachable by nothing but this process.
function stateFilePath(): string {
  return (
    process.env.CAIRN_RECONCILE_STATE_FILE ??
    path.join(contextVaultPath(), CAIRN_RECONCILE_STATE_FILE)
  );
}

// `rescanAll` is set for a marker written before argus#484. Write refusals
// were recorded nowhere then, so the retry set cannot bring them back; one full
// scan finds them again, and seeds `mirroredBodyHashes` for every file in step.
async function loadState(): Promise<{ state: ReconcileState; rescanAll: boolean }> {
  try {
    const raw = await readFile(stateFilePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<ReconcileState>;
    const state: ReconcileState = {
      lastUpdatedAt: typeof parsed.lastUpdatedAt === "string" ? parsed.lastUpdatedAt : null,
      lastDeletedAt: typeof parsed.lastDeletedAt === "string" ? parsed.lastDeletedAt : null,
      reconciledKeys: Array.isArray(parsed.reconciledKeys)
        ? parsed.reconciledKeys.filter((k) => typeof k === "string")
        : [],
      conflicts: Array.isArray(parsed.conflicts) ? (parsed.conflicts as ReconcileConflict[]) : [],
      mirroredBodyHashes:
        parsed.mirroredBodyHashes && typeof parsed.mirroredBodyHashes === "object"
          ? Object.fromEntries(
              Object.entries(parsed.mirroredBodyHashes).filter(([, v]) => typeof v === "string")
            )
          : {},
      untypedTombstonesRescanned: parsed.untypedTombstonesRescanned === true,
    };
    return { state, rescanAll: parsed.mirroredBodyHashes === undefined };
  } catch {
    // Missing or unreadable marker means "never run here" — scan everything.
    // Erring towards a full scan is safe (mirror writes are idempotent);
    // erring towards skipping would silently lose rows.
    return {
      state: {
        lastUpdatedAt: null,
        lastDeletedAt: null,
        reconciledKeys: [],
        conflicts: [],
        mirroredBodyHashes: {},
        untypedTombstonesRescanned: false,
      },
      rescanAll: true,
    };
  }
}

async function saveState(state: ReconcileState): Promise<void> {
  const filePath = stateFilePath();
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(state, null, 2), "utf8");
}

function markerChanged(before: ReconcileState, after: ReconcileState): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}

// Whether a run that wrote and deleted nothing must still commit its marker
// (argus#772). Refusals are recorded at once: they are the retry set and the
// thing a person has to act on. So is the one-time rescan's seeding, or it would
// rescan every run. Everything else a quiet run changes is position — the
// cursors, reconciledKeys, mirroredBodyHashes for rows already in step — and
// waits for the next commit that writes, or for a cursor a day behind.
function markerMustBeRecorded(
  before: ReconcileState,
  after: ReconcileState,
  rescanAll: boolean,
  nowMs: number
): boolean {
  if (!markerChanged(before, after)) return false;
  if (rescanAll) return true;
  if (before.untypedTombstonesRescanned !== after.untypedTombstonesRescanned) return true;
  if (JSON.stringify(before.conflicts) !== JSON.stringify(after.conflicts)) return true;
  const stale = (cursor: string | null): boolean => {
    const ms = cursor === null ? Number.NaN : Date.parse(cursor);
    return Number.isNaN(ms) || nowMs - ms >= CAIRN_RECONCILE_BOOKKEEPING_MAX_AGE_MS;
  };
  const updatedMoved = before.lastUpdatedAt !== after.lastUpdatedAt;
  const deletedMoved = before.lastDeletedAt !== after.lastDeletedAt;
  if (!updatedMoved && !deletedMoved) return stale(before.lastUpdatedAt);
  return (updatedMoved && stale(before.lastUpdatedAt)) || (deletedMoved && stale(before.lastDeletedAt));
}

function heartbeatFilePath(): string {
  return process.env.CAIRN_RECONCILE_HEARTBEAT_FILE ?? path.join(os.homedir(), CAIRN_RECONCILE_HEARTBEAT_FILE);
}

// Records that a run happened, and how it ended. The one file to read when
// asking whether the timer is alive — and, since argus#484, which refusals are
// still outstanding, so a SessionStart signal can surface them without reading
// the vault. Returns an error message rather than
// throwing: a heartbeat that cannot be written must not turn a reconcile that
// succeeded into one reported as failed — but it must not vanish either.
//
// `held` (memory-mcp#5) lists commits the pre-push gate refused to push, from any
// writer: a held remember or forget has no other durable trace than its error.
// Omitted when there are none.
async function writeHeartbeat(lastRunAt: string, result: ReconcileResult, held: HeldCommit[]): Promise<string | null> {
  const filePath = heartbeatFilePath();
  const heldField = held.length > 0 ? { held } : {};
  const record = result.ok
    ? {
        lastRunAt,
        ok: true,
        written: result.written,
        deleted: result.deleted,
        committed: result.committed,
        refusals: result.outstanding.map(({ key, reason, detail, seenAt }) => ({ key, reason, detail, seenAt })),
        ...heldField,
      }
    : { lastRunAt, ok: false, error: result.error, ...heldField };
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(record, null, 2), "utf8");
    return null;
  } catch (err) {
    return `could not write heartbeat ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function hasSourceTag(tags: string[]): boolean {
  return tags.some((t) => t.startsWith(CAIRN_SOURCE_TAG_PREFIX));
}

// Compared as instants, not strings: the store's timestamps are not guaranteed
// to share a textual format across backends (Supabase's `+00:00` vs D1's `Z`),
// and lexicographic comparison across the two silently misorders rows.
function updatedAtMs(row: Memory): number {
  const ms = Date.parse(row.updated_at);
  return Number.isNaN(ms) ? 0 : ms;
}

const shortHash = (hash: string | null | undefined): string => (hash ? hash.slice(0, 12) : "none");

// Which side differs and how to settle it, in the words someone fixing it at
// SessionStart needs (argus#484). Both resolutions go through memory_remember,
// which rewrites the file and the store together; the next run then finds the
// two in step and drops the refusal.
function divergedDetail(opts: {
  file: string;
  key: string;
  row: Memory;
  onDiskBodyHash?: string;
  lastMirroredBodyHash: string | null;
}): string {
  const { file, key, row, onDiskBodyHash, lastMirroredBodyHash } = opts;
  const mirrored = lastMirroredBodyHash
    ? `the last version mirrored here (${shortHash(lastMirroredBodyHash)})`
    : "any version on record as mirrored here";
  return (
    `${file}: its body (sha256 ${shortHash(onDiskBodyHash)}) matches neither the store's current body ` +
    `(${shortHash(row.content_hash)}, updated ${row.updated_at}) nor ${mirrored}, so it was edited in the vault ` +
    `and the store's version was not written over it. To keep the file, memory_remember key "${key}" with the ` +
    `file's body. To keep the store, memory_remember key "${key}" with the store's content (memory_recall). ` +
    `Retried every run until the two agree.`
  );
}

interface ReconcileOptions {
  service: ReconcilerStore;
  storeLimit?: number;
  defaultSourceTag?: string;
  now?: () => Date;
  // How long to wait for the kb git lock (context#209) before failing the
  // run. Defaults to RECONCILE_LOCK_WAIT_SECONDS; overridden by tests.
  lockWaitSeconds?: number;
}

// memory-mcp#120, Cairn rename phase 5. The pages in `changed` whose old wikilink form is still
// present, or whose markdown links name nothing in the vault's files or frontmatter names and no
// page this batch writes, with the links and the reason. Kept out of the commit so one broken page
// cannot hold every other page at the vault's gate. A live store row is not enough: its page may
// have been deleted from the vault (memory-mcp#183). Empty when no page has a link problem.
interface HeldLinks {
  reason: "wikilink" | "dangling-link";
  refs: LinkRef[];
}

const linkStem = (name: string): string => (name.split("/").pop() ?? name).trim().toLowerCase().replace(/\.md$/, "");

async function danglingPages(
  changed: readonly Memory[],
  deletedPaths: ReadonlySet<string> = new Set()
): Promise<Map<string, HeldLinks>> {
  const linked = changed.filter((row) => row.content.includes("[[") || row.content.includes("]("));
  const refused = new Map<string, HeldLinks>();
  if (linked.length === 0) return refused;
  const vaultRoot = contextVaultPath();
  const memDir = path.relative(vaultRoot, contextMemoryDir()).split(path.sep).join("/");
  const vault = await vaultLinkTargets(vaultRoot);
  const notInVault: { key: string; entries: { ref: LinkRef; candidates: string[] }[] }[] = [];
  for (const row of linked) {
    const oldForm = wikilinkRefs(row.content);
    if (oldForm.length > 0) {
      refused.set(row.key, { reason: "wikilink", refs: oldForm });
      continue;
    }
    const entries: { ref: LinkRef; candidates: string[] }[] = [];
    for (const ref of markdownFileRefs(row.content)) {
      const href = markdownLinkHref(ref.raw);
      if (href && vault.resolvesHref) {
        if (vault.resolvesHref(href, memDir, deletedPaths)) continue;
        entries.push({ ref, candidates: vaultHrefCandidates(href, memDir) });
        continue;
      }
      if (vault.fileNamed(ref.target) || (await vault.frontmatterNamed(ref.target))) continue;
      entries.push({ ref, candidates: [linkStem(ref.target)] });
    }
    if (entries.length > 0) notInVault.push({ key: row.key, entries });
  }
  // Holding a page can strand one that links to it, so repeat until nothing more is held.
  let heldMore = true;
  while (heldMore) {
    heldMore = false;
    const written = new Set<string>();
    for (const row of changed) {
      if (refused.has(row.key)) continue;
      const fileName = mirrorFileNameFor(row.type as MemoryType, row.key).toLowerCase();
      written.add(memDir ? `${memDir.toLowerCase()}/${fileName}` : fileName);
      written.add(linkStem(fileName));
    }
    for (const { key, entries } of notInVault) {
      if (refused.has(key)) continue;
      const dangling = entries
        .filter(({ candidates }) => !candidates.some((candidate) => written.has(candidate)))
        .map(({ ref }) => ref);
      if (dangling.length === 0) continue;
      refused.set(key, { reason: "dangling-link", refs: dangling });
      heldMore = true;
    }
  }
  return refused;
}

function linkProblemDetail(row: Memory, held: HeldLinks): string {
  const file = mirrorFileNameFor(row.type as MemoryType, row.key);
  if (held.reason === "wikilink") {
    const links = held.refs.map((ref) => `${file} body line ${ref.line}: ${ref.raw}`).join("; ");
    return (
      `${links} is a wikilink and the vault no longer accepts that form. The page was held out of this commit, ` +
      `so the other pages in it were written. Rewrite it as a markdown link with memory_remember key ` +
      `"${row.key}", for example [Title](name.md). Retried every run.`
    );
  }
  const links = held.refs.map((ref) => `${file} body line ${ref.line}: ${ref.raw} names no page`).join("; ");
  return (
    `${links}. The page was held out of this commit, so the other pages in it were written. ` +
    `Fix the link with memory_remember key "${row.key}", or create the page it names. Retried every run.`
  );
}

export async function reconcileContextMirror(opts: ReconcileOptions): Promise<ReconcileResult> {
  const now = opts.now ?? (() => new Date());
  const result = await runReconcile({ ...opts, now });
  // A clean run leaves the vault matching the store, which supersedes whatever the
  // gate held earlier; a run that failed leaves them for someone to look at.
  if (result.ok) await clearHeldMirrorCommits();
  const heartbeatError = await writeHeartbeat(now().toISOString(), result, await heldMirrorCommits());
  if (!heartbeatError) return result;
  if (!result.ok) return { ok: false, error: `${result.error}; ${heartbeatError}` };
  return { ...result, warning: result.warning ? `${result.warning}; ${heartbeatError}` : heartbeatError };
}

async function runReconcile(opts: ReconcileOptions): Promise<ReconcileResult> {
  const {
    service,
    storeLimit = CAIRN_RECONCILE_STORE_LIMIT,
    defaultSourceTag = CAIRN_DEFAULT_SOURCE_TAG,
    now = () => new Date(),
    lockWaitSeconds = RECONCILE_LOCK_WAIT_SECONDS,
  } = opts;

  try {
    // Before anything is written, stamped or saved (argus#429). Refusing only
    // at commit time would still leave a full run of mirror writes, and an
    // advanced marker, dirty on disk in a vault someone has to repair.
    const unsafe = await unsafeVaultState();
    if (unsafe) {
      return {
        ok: false,
        error:
          `cairn vault has a ${unsafe} — refusing to reconcile until it is on main with ` +
          `no git operation in progress. Nothing was written.`,
      };
    }

    // Publish, then reveal (argus#437). Everything from reading the marker to
    // committing runs in a scratch worktree and is pushed from there; the live
    // vault only fast-forwards afterwards. The marker is read there too, since
    // the copy being published is the one the next run must build on.
    const published = await withPublishedVault(async (): Promise<ReconcileResult> => {
      const { state, rescanAll } = await loadState();
      const rows = await service.getAllMemories(storeLimit);
      // Cursor from the listing as read, before any stamping or pending-link
      // upgrade mutates a row's updated_at: a row written between the listing
      // and such an update must not fall behind the new cursor (agent-memory#31).
      const listedMaxUpdatedAt = rows.reduce<number | null>((acc, r) => {
        const ms = updatedAtMs(r);
        return acc === null || ms > acc ? ms : acc;
      }, null);

      // A listing at or above the cap might be a prefix of a larger set, so the
      // rows past the cap would look forgotten. Writes stay safe (they are
      // idempotent); deletions do not, so they are skipped for this run.
      const possiblyTruncated = rows.length >= storeLimit;

      const markerMs = state.lastUpdatedAt === null ? null : Date.parse(state.lastUpdatedAt);
      // Refused writes are re-examined every run whatever the cursor says
      // (argus#484). The cursor still advances past them — holding it back
      // would re-scan every newer row for as long as one file stays diverged.
      const retryKeys = new Set(state.conflicts.filter((c) => WRITE_REFUSALS.has(c.reason)).map((c) => c.key));
      // `>=`, not `>`: two rows can share the marker's millisecond, and skipping
      // one loses it permanently. Re-processing the boundary row costs nothing —
      // an unchanged mirror stages no bytes and contributes nothing to the commit.
      const sinceCursor = (r: Memory): boolean =>
        markerMs === null || Number.isNaN(markerMs) || updatedAtMs(r) >= markerMs;
      const changed = rows.filter(
        (r) => r.type !== null && (sinceCursor(r) || retryKeys.has(r.key) || rescanAll)
      );

      // memory-mcp#119. Swap pending GitHub issue/PR URLs and unmirrored session
      // ids in ## Links for their vault pages once mirrored in ISSUES/ or SESSIONS/.
      const preUpgradeHashes = new Map<string, string | null | undefined>();
      const pendingRows = rows
        .filter((r) => r.type !== null)
        .map((r) => ({ row: r, pending: extractPendingLinks(r.content) }))
        .filter((item) => item.pending.sessionId !== undefined || item.pending.issue !== undefined);
      if (pendingRows.length > 0) {
        const resolver = createVaultSourceResolver(contextVaultPath());
        const changedKeys = new Set(changed.map((r) => r.key));
        for (const { row, pending } of pendingRows) {
          const sessionPage = pending.sessionId ? await resolver.resolveSessionPage(pending.sessionId).catch(() => null) : null;
          const issuePage = pending.issue ? await resolver.resolveIssuePage(pending.issue).catch(() => null) : null;
          if (!sessionPage && !issuePage) continue;
          const upgraded = replacePendingLinks(row.content, {
            sessionPage: sessionPage ?? undefined,
            issuePage: issuePage ?? undefined,
          });
          if (upgraded === row.content) continue;
          preUpgradeHashes.set(row.key, row.content_hash);
          if (service.upsertMemory) {
            const lifecycle: MemoryLifecycle = {};
            if (row.status !== undefined) lifecycle.status = row.status;
            if (row.stale_after !== undefined) lifecycle.stale_after = row.stale_after;
            if (row.superseded_by !== undefined) lifecycle.superseded_by = row.superseded_by;
            if (row.superseded_at !== undefined) lifecycle.superseded_at = row.superseded_at;
            const updatedRow = await service.upsertMemory(
              row.key,
              upgraded,
              row.tags ?? [],
              row.type as MemoryType,
              row.applies_to ?? undefined,
              row.topics ?? undefined,
              lifecycle
            );
            Object.assign(row, updatedRow);
          } else {
            row.content = upgraded;
          }
          if (!changedKeys.has(row.key)) {
            changed.push(row);
            changedKeys.add(row.key);
          }
        }
      }

      // Stamp provenance BEFORE mirroring, so the mirrored file reflects the row
      // as the store will hold it rather than a version already superseded.
      // Only rows new since the cursor: a retried or rescanned row was stamped
      // when it first came through, and stamping the whole store on the
      // one-time rescan would bump every row's updated_at for nothing.
      let stamped = 0;
      const staleSnapshots = new Set<string>();
      for (const row of changed) {
        row.tags = row.tags ?? [];
        if (!sinceCursor(row)) continue;
        if (hasSourceTag(row.tags)) continue;
        const tags = [...row.tags, defaultSourceTag];
        const updated = await service.stampSourceIfUnchanged(row.key, row.updated_at, tags);
        if (!updated) {
          staleSnapshots.add(row.key);
          continue;
        }
        Object.assign(row, updated);
        stamped++;
      }

      // Tombstones, not absences (ADR-006). `deleted_at` is a caller saying
      // "forget this"; a row simply missing from the listing could equally be a
      // store defect, and acting on that would cascade into vault-wide file loss.
      const tombstones = await service.getTombstonedMemories(state.lastDeletedAt, storeLimit);

      // One look back, for untyped tombstones only (argus#762). Builds before
      // this skipped them while the cursor moved on, so any already behind it
      // were never examined. Typed ones behind it were settled or refused
      // already and are not re-judged. Not marked done on a listing that may be
      // truncated, so a cut-off tombstone is reached on a later run.
      let untypedTombstonesRescanned = state.untypedTombstonesRescanned;
      if (!untypedTombstonesRescanned) {
        if (state.lastDeletedAt !== null) {
          const all = await service.getTombstonedMemories(null, storeLimit);
          const seen = new Set(tombstones.map((t) => t.key));
          tombstones.unshift(...all.filter((t) => t.type === null && !seen.has(t.key)));
          untypedTombstonesRescanned = all.length < storeLimit;
        } else {
          untypedTombstonesRescanned = tombstones.length < storeLimit;
        }
      }

      // Carried deletion refusals are re-judged every run (argus#879), as refused
      // writes are. A tombstone behind the cursor is otherwise never looked at
      // again, so a refusal whose cause had gone (the page deleted or renamed
      // away, the store row purged) stood in the marker and the heartbeat for ever.
      // Re-running the same guards on the same tombstone cannot delete anything the
      // first look would not have. A carried key with no tombstone left in the
      // store has nothing to refuse and is settled; that is only concluded from a
      // listing that cannot have been cut short.
      const staleKeys = new Set<string>();
      const carriedDeletionKeys = new Set(
        state.conflicts.filter((c) => !WRITE_REFUSALS.has(c.reason)).map((c) => c.key)
      );
      if (carriedDeletionKeys.size > 0) {
        const everyTombstone = await service.getTombstonedMemories(null, storeLimit);
        const examined = new Set(tombstones.map((t) => t.key));
        for (const t of everyTombstone) {
          if (carriedDeletionKeys.has(t.key) && !examined.has(t.key)) tombstones.push(t);
        }
        if (everyTombstone.length < storeLimit) {
          const present = new Set(everyTombstone.map((t) => t.key));
          for (const key of carriedDeletionKeys) if (!present.has(key)) staleKeys.add(key);
        }
      }

      // Every name a live row claims: its key, and for a typed row the
      // `<type>_<slug>` it mirrors to. An untyped tombstone matches a page by
      // `name == key`, so a page any live row could claim is not its to delete.
      const liveClaims = new Map<string, string>();
      for (const r of rows) {
        liveClaims.set(r.key, r.key);
        if (r.type !== null) liveClaims.set(mirrorFileNameFor(r.type, r.key).replace(/\.md$/, ""), r.key);
      }

      const nowIso = now().toISOString();
      const newConflicts: ReconcileConflict[] = [];
      // Keys whose disagreement this run settled: a write that landed (or found
      // the file already in step), or a tombstone carried out.
      const settledKeys = new Set<string>(staleKeys);
      const claimedNotes: string[] = [];
      const mirroredBodyHashes: Record<string, string> = { ...state.mirroredBodyHashes };

      const resolvedLastUpdatedAt =
        listedMaxUpdatedAt === null ? state.lastUpdatedAt : new Date(listedMaxUpdatedAt).toISOString();
      const maxDeletedAt = tombstones.reduce<string | null>(
        (acc, t) => (acc === null || t.deleted_at > acc ? t.deleted_at : acc),
        null
      );

      function nextState(refusals: ReconcileConflict[]): ReconcileState {
        // Refusals carry forward. An unresolved conflict stays visible until the
        // disagreement is settled, deduped on key so it is recorded once rather
        // than once per run — ADR-006 reports, it never escalates. A refusal
        // repeated on a later run keeps the time it was FIRST seen, so a
        // persisting one leaves the marker byte-identical and a quiet run stays
        // quiet: no commit, no churn (argus#484).
        const carried = state.conflicts.filter(
          (c) => !settledKeys.has(c.key) && !refusals.some((n) => n.key === c.key)
        );
        const repeated = refusals.map((n) => {
          const prior = state.conflicts.find((c) => c.key === n.key && c.reason === n.reason);
          return prior ? { ...n, seenAt: prior.seenAt } : n;
        });
        return {
          lastUpdatedAt: resolvedLastUpdatedAt,
          // `>=` on the read side means the boundary tombstone is re-examined
          // next run, which is free: a satisfied tombstone finds no file and
          // does nothing.
          lastDeletedAt: maxDeletedAt ?? state.lastDeletedAt,
          // Every key this run reconciled, which is what the files→store reindex
          // consults before absence-deleting a row (ADR-006). A key it has never
          // seen is a row that may simply be awaiting its first run.
          // A new page the commit hook held was never written, so it is not marked reconciled: the
          // reindex would otherwise read its missing file as a deletion and drop the row.
          reconciledKeys: [
            ...new Set([
              ...state.reconciledKeys,
              ...changed.filter((r) => !refusals.some((n) => n.key === r.key && n.reason.startsWith("commit-refused"))).map((r) => r.key),
            ]),
          ],
          conflicts: [...carried, ...repeated],
          // Sorted, so the marker's bytes depend on its contents alone.
          mirroredBodyHashes: Object.fromEntries(
            Object.entries(mirroredBodyHashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          ),
          untypedTombstonesRescanned,
        };
      }

      // Inside withPublishedVault's scratch worktree, and outside its two lock windows:
      // staging this batch is file work no other writer can see (memory-mcp#148).
      const result = await (async () => {
        let written = 0;
        const failures: string[] = [];
        const conflicts: string[] = [];
        const diverged: string[] = [];
        const stagedWrites: StagedWrite[] = [];
        // The store key each staged write or delete belongs to, so a commit refusal can hold its page back.
        const stagedKeys = new Map<StagedWrite | StagedDelete, string>();

        // Read once, at the start of the batch, so a file this run protects cannot turn
        // dirty halfway through it. The live vault is the one being read: the writes below
        // land in the scratch tree, so what matters is the edits a person or Syncthing made
        // here, and another writer's git step can no longer be excluded from this read now
        // that the batch does not hold the lock (memory-mcp#148). A read git refuses outright
        // is caught by locallyModifiedMirrorFiles and protects nothing extra; the reveal then
        // refuses to fast-forward over the same edit, which is the backstop.
        const protectedFiles = await locallyModifiedMirrorFiles();
        // What held commits carried for each page: a new page takes its description and topics
        // from there, since the store has no column for the description (#184).
        const heldFallbacks = await heldPageFallbacks();

        // A memory_forget through the Worker soft-deletes the row and leaves the
        // file. Each tombstone is resolved to its page by frontmatter `name` and
        // deleted only if the body still hashes to what the store recorded.
        // Staged before danglingPages so a page linking a file deleted in this
        // same batch is held out on its own instead of holding the whole commit
        // at the vault gate (memory-mcp#218).
        let deleted = 0;
        const stagedDeletes: StagedDelete[] = [];
        const deletedPaths = new Set<string>();
        const vaultRoot = contextVaultPath();
        for (const tomb of tombstones) {
          let expectedHash = tomb.content_hash ?? null;
          if (tomb.type === null) {
            // ADR-006 amendment (argus#762). An untyped row has no recorded
            // hash, so the gate hashes the content the store still holds —
            // exactly what upsertMemory would have stamped. It checks the page
            // against the store's body; it does not backfill a guess.
            const claimant = liveClaims.get(tomb.key);
            if (claimant !== undefined) {
              // Settled, not refused (argus#879). The page is the live memory's
              // and stays; there is nothing left for a person to decide, and a
              // refusal held for it never cleared.
              settledKeys.add(tomb.key);
              claimedNotes.push(`${tomb.key} (live memory "${claimant}")`);
              continue;
            }
            if (possiblyTruncated) {
              newConflicts.push({
                key: tomb.key,
                reason: "name-claimed",
                detail:
                  `the store listing may be truncated at ${storeLimit} rows, so no live memory can be ` +
                  `ruled out as claiming the name ${tomb.key}. Nothing was deleted.`,
                seenAt: nowIso,
              });
              continue;
            }
            if (expectedHash === null && typeof tomb.content === "string") {
              expectedHash = await hashMemoryBody(tomb.content);
            }
          }
          const staged = await stageMirrorDelete({
            type: tomb.type,
            key: tomb.key,
            expectedHash,
            // A file still at the body last mirrored here is a stale mirror of
            // an earlier store version, not a hand edit (argus#559).
            lastMirroredBodyHash: state.mirroredBodyHashes[tomb.key] ?? null,
            deletedAt: tomb.deleted_at,
          });
          if (staged.refused) {
            newConflicts.push({
              key: tomb.key,
              reason: staged.refused,
              detail:
                staged.refused === "ambiguous"
                  ? `${staged.candidates?.length ?? 0} pages claim this name: ${(staged.candidates ?? []).join(", ")}`
                  : staged.refused === "name-mismatch"
                    ? `${staged.filePath} sits at this key's derived path but claims another memory's name`
                    : staged.refused === "touched-after-tombstone"
                      ? `${staged.filePath} was committed in the vault after this key was forgotten ` +
                        `(${tomb.deleted_at}), so the forget predates the page as it stands. To keep it, ` +
                        `memory_remember key "${tomb.key}" with the file's body. To delete it, memory_forget it again.`
                      : staged.refused === "not-a-memory"
                        ? `${staged.filePath} is named ${tomb.key} but its frontmatter type is not a memory ` +
                          `type, so it is not a memory page and was left alone`
                        : `${staged.filePath} no longer hashes to the body the store recorded, ` +
                          `nor to the last version mirrored here`,
              seenAt: nowIso,
            });
            continue;
          }
          // Zero matches means the tombstone is already satisfied — the ordinary
          // case, since a stdio forget deletes the file synchronously.
          if (staged.existed) {
            deleted++;
            deletedPaths.add(path.relative(vaultRoot, staged.filePath).split(path.sep).join("/").toLowerCase());
            if (staged.archivePath) {
              deletedPaths.add(path.relative(vaultRoot, staged.archivePath).split(path.sep).join("/").toLowerCase());
            }
          }
          settledKeys.add(tomb.key);
          delete mirroredBodyHashes[tomb.key];
          stagedDeletes.push(staged);
          stagedKeys.set(staged, tomb.key);
        }

        // Skipped on a truncated listing: a link to a row past the cap would look dangling. The vault's
        // gate still checks the commit, so the batch is then held as a whole, as before this check.
        const dangling = possiblyTruncated
          ? new Map<string, HeldLinks>()
          : await danglingPages(
              changed.filter((r) => !staleSnapshots.has(r.key)),
              deletedPaths
            );

        for (const row of changed) {
          if (staleSnapshots.has(row.key)) continue;
          const heldLinks = dangling.get(row.key);
          if (heldLinks) {
            newConflicts.push({
              key: row.key,
              reason: heldLinks.reason,
              detail: linkProblemDetail(row, heldLinks),
              seenAt: nowIso,
            });
            continue;
          }
          const bodyHash = await hashMemoryBody(row.content);
          const lastMirroredBodyHash = state.mirroredBodyHashes[row.key] ?? null;
          const staged = await stageMirrorWrite({
            type: row.type as MemoryType,
            key: row.key,
            content: row.content,
            // The body the store last recorded. An existing file that no longer
            // hashes to it moved on independently, and only a human knows which
            // version is wanted — so the write is declined (argus#379).
            expectedBodyHash: preUpgradeHashes.has(row.key) ? preUpgradeHashes.get(row.key) : row.content_hash,
            // ...unless it still hashes to the body last mirrored here, which
            // makes it a stale mirror rather than an edit (argus#484).
            lastMirroredBodyHash,
            // The store holds a row, not a file: no description column, and no
            // column for any of the legacy keys the vault's files carry. Without
            // this the mirror would derive a description from the body's first
            // line on every write and drop everything it does not manage.
            preserveExistingFrontmatter: true,
            // Scopes are a real column, unlike topics below, so they round-trip.
            // Omitting them silently stripped `applies_to:` from every scoped
            // memory the reconciler touched — the field is emitted from this
            // argument alone, so an absent one reads as "no scopes" rather than
            // "leave whatever is on disk".
            appliesTo: row.applies_to ?? undefined,
            status: row.status,
            staleAfter: row.stale_after,
            supersededBy: row.superseded_by,
            supersededAt: row.superseded_at,
            // The store's topics (D1 has a column for them, migration 0007). A
            // row with none keeps the page's own; a new page takes the fallback.
            topics: row.topics ?? undefined,
            fallback: heldFallbacks.get(mirrorFileNameFor(row.type as MemoryType, row.key)),
            protectedFiles,
          });
          if (staged.conflicted) {
            const file = path.basename(staged.filePath);
            (staged.diverged ? diverged : conflicts).push(file);
            newConflicts.push({
              key: row.key,
              reason: staged.diverged ? "diverged" : "uncommitted",
              detail: staged.diverged
                ? divergedDetail({ file, key: row.key, row, onDiskBodyHash: staged.onDiskBodyHash, lastMirroredBodyHash })
                : `${file} carries an uncommitted edit in the vault, so the store's version ` +
                  `(updated ${row.updated_at}) was not written over it. Commit the edit and carry it to the store ` +
                  `with memory_remember key "${row.key}", or discard it with git checkout. Retried every run.`,
              seenAt: nowIso,
            });
            continue;
          }
          // The file now carries this row's body, whether or not bytes moved.
          mirroredBodyHashes[row.key] = bodyHash;
          settledKeys.add(row.key);
          if (staged.changed) written++;
          stagedWrites.push(staged);
          stagedKeys.set(staged, row.key);
        }

        // A quiet run must neither commit nor touch the marker. Committing every
        // run is the commit spam ADR-005 decision 4 exists to prevent; rewriting
        // the tracked marker without committing it leaves it dirty, which is
        // what stopped kb-sync merging (argus#429). A run whose only change
        // is bookkeeping counts as quiet too, until markerMustBeRecorded says
        // otherwise (argus#772).
        // The vault's commit hook can refuse one staged page. That page is held out of
        // the commit, its key goes to the marker as a refusal, and the rest of the batch
        // is committed, so one bad page cannot block every other write (agent-memory#45).
        const vaultRelative = (filePath: string): string => path.relative(vaultRoot, filePath).split(path.sep).join("/");
        const pathsOfStaged = (staged: StagedWrite | StagedDelete): string[] => {
          const archivePath = "existed" in staged ? staged.archivePath : staged.archive?.filePath;
          return [staged.filePath, archivePath].filter((filePath): filePath is string => filePath !== undefined).map(vaultRelative);
        };
        const takeStagedFor = <T extends StagedWrite | StagedDelete>(list: T[], key: string): T[] => {
          const taken: T[] = [];
          for (let index = list.length - 1; index >= 0; index -= 1) {
            if (stagedKeys.get(list[index]) === key) taken.push(...list.splice(index, 1));
          }
          return taken;
        };
        // Takes a key's staged writes and deletes out of this batch, records it as a conflict,
        // and puts its paths in holdBack so the next commit attempt keeps them out.
        const holdStagedKey = (key: string, conflict: Pick<ReconcileConflict, "reason" | "detail">, holdBack: Set<string>): void => {
          for (const taken of takeStagedFor(stagedWrites, key)) {
            for (const heldPath of pathsOfStaged(taken)) holdBack.add(heldPath);
            if (taken.changed) written -= 1;
          }
          for (const taken of takeStagedFor(stagedDeletes, key)) {
            for (const heldPath of pathsOfStaged(taken)) holdBack.add(heldPath);
            if (taken.existed) deleted -= 1;
          }
          settledKeys.delete(key);
          if (key in state.mirroredBodyHashes) mirroredBodyHashes[key] = state.mirroredBodyHashes[key];
          else delete mirroredBodyHashes[key];
          newConflicts.push({ key, reason: conflict.reason, detail: conflict.detail, seenAt: nowIso });
        };
        // A page that links to a held page would reach main with a link to nothing, and the vault
        // lint then turns red for every writer. Such pages are held too, until none staged links to a held page.
        const holdPagesLinkingToHeld = async (holdBack: Set<string>): Promise<void> => {
          for (;;) {
            const stagedKeysNow = new Set(stagedWrites.map((staged) => stagedKeys.get(staged)));
            const stillStaged = changed.filter((row) => stagedKeysNow.has(row.key));
            if (stillStaged.length === 0) return;
            const heldAsDeleted = new Set([...deletedPaths, ...[...holdBack].map((heldPath) => heldPath.toLowerCase())]);
            const dangling = await danglingPages(stillStaged, heldAsDeleted);
            let heldAny = false;
            for (const [key, links] of dangling) {
              const row = stillStaged.find((candidate) => candidate.key === key);
              if (row === undefined) continue;
              holdStagedKey(key, { reason: links.reason, detail: linkProblemDetail(row, links) }, holdBack);
              heldAny = true;
            }
            if (!heldAny) return;
          }
        };
        const commitBatch = async (): Promise<{ committed: boolean; warning?: string }> => {
          const holdBack = new Set<string>();
          for (;;) {
            const next = nextState(newConflicts);
            const bookkeepingOnly = written === 0 && deleted === 0;
            // Archived full pages this run removes (179): a write that drops its archive,
            // and a delete that takes its archive with it. Named in the subject so a
            // removal of the only full copy is visible in the log.
            const archiveRemovals =
              stagedWrites.filter((staged) => staged.archive?.expected === null).length +
              stagedDeletes.filter((staged) => staged.archivePath !== undefined).length;
            if (bookkeepingOnly && !markerMustBeRecorded(state, next, rescanAll, now().getTime())) {
              return { committed: false };
            }
            // Saved BEFORE the commit, inside the lock, so the marker is staged by
            // the same `git add` and lands in the same commit. ADR-006 makes it a
            // tracked file precisely so the reindex and CI can read it. Saved again
            // on every retry, so a held page is not marked as mirrored.
            await saveState(next);
            const result = await commitContextMirror(
              `memory: reconcile ${written} write(s), ${deleted} deletion(s), ${archiveRemovals} archive removal(s) from the store` +
                ` via the store→files reconciler` +
                // Only the marker changes, and no context workflow has anything
                // to check in it: Supabase sync is path-filtered to the memory directories and
                // the lint already skips reconciler pushes (context#266). Without
                // this each one still creates a skipped run (argus#772).
                (bookkeepingOnly ? " [skip ci]" : "") +
                // The store has no reason column (context#214), so a Worker
                // update's why cannot survive the trip. Say so rather than omit it.
                (written > 0 ? "\n\nreason: (not supplied — Worker write)" : ""),
              { holdBack }
            );
            if (!result.refused || result.refused.length === 0) return result;
            for (const refusal of result.refused) {
              const held = [...stagedWrites, ...stagedDeletes].find((staged) => pathsOfStaged(staged).includes(refusal.path));
              const key = held === undefined ? undefined : stagedKeys.get(held);
              if (held === undefined || key === undefined) {
                throw new Error(`the vault's commit hook refused ${refusal.path}, which this run did not stage as a memory page`);
              }
              // A held deletion is re-judged from its tombstone each run; a held write is a retry-set row.
              holdStagedKey(
                key,
                {
                  reason: "existed" in held ? "commit-refused-delete" : "commit-refused",
                  detail:
                    `${refusal.path} was refused by the vault's commit hook (rule ${refusal.rule}), so it was held out ` +
                    `of this commit and the other pages were committed. Retried every run; the hook's matched text is not recorded.`,
                },
                holdBack
              );
            }
            await holdPagesLinkingToHeld(holdBack);
          }
        };
        const commit = await commitBatch();

        // Verify after the commit, not before: a concurrent writer (another
        // session, a manual edit, a Syncthing sync) can leave the commit a silent
        // no-op, and reading disk back is the only thing that catches it.
        // A rebase onto another writer's hub split can replay cleanly and re-tag a page's `topics:`
        // (memory-mcp#112). The page on disk is then what was pushed, so adopt it as the single writer does.
        for (const staged of stagedWrites) {
          await adoptHubRetags(staged);
          const failure = await verifyStagedWrite(staged);
          if (failure) failures.push(failure);
        }
        for (const staged of stagedDeletes) {
          const failure = await verifyStagedDelete(staged);
          if (failure) failures.push(failure);
        }

        return { written, deleted, committed: commit.committed, warning: commit.warning, failures, conflicts, diverged };
      })();

      if (result.failures.length > 0) {
        return { ok: false, error: result.failures.join("; ") };
      }

      // Only writes read the full listing now. Deletion is tombstone-driven, so a
      // truncated listing can no longer be mistaken for a set of forgotten rows —
      // it just means some writes wait for the next run.
      const truncationWarning = possiblyTruncated
        ? `store listing truncated at ${storeLimit} rows — the remainder mirrors on the next run`
        : undefined;

      const commitRefusals = newConflicts.filter((c) => c.reason.startsWith("commit-refused"));
      const commitRefusalWarning =
        commitRefusals.length > 0
          ? `${commitRefusals.length} page(s) refused by the vault's commit hook and held out of the commit ` +
            `(${commitRefusals.map((c) => c.key).join(", ")}) — the other pages were committed; each is in the ` +
            `heartbeat's refusals with its rule and retried every run`
          : undefined;
      const danglingRefusals = newConflicts.filter((c) => c.reason === "dangling-link" || c.reason === "wikilink");
      const danglingWarning =
        danglingRefusals.length > 0
          ? `${danglingRefusals.length} page(s) held out of the commit for a link problem ` +
            `(${danglingRefusals.map((c) => `${c.key}: ${c.reason}`).join(", ")}) — each is in the heartbeat's refusals and retried every run`
          : undefined;

      const deletionRefusals = newConflicts.filter((c) => !WRITE_REFUSALS.has(c.reason));
      const refusalWarning =
        deletionRefusals.length > 0
          ? `${deletionRefusals.length} deletion(s) refused and recorded in the marker ` +
            `(${deletionRefusals.map((c) => `${c.key}: ${c.reason}`).join(", ")}) — the file and the tombstone both stand`
          : undefined;

      const claimedWarning =
        claimedNotes.length > 0
          ? `${claimedNotes.length} untyped tombstone(s) name a page a live memory claims, so nothing was ` +
            `deleted and nothing is held as a refusal: ${claimedNotes.join(", ")}`
          : undefined;

      // Repeated on every run until resolved, since each is retried every run.
      const divergedWarning =
        result.diverged.length > 0
          ? `${result.diverged.length} mirror file(s) have diverged from the store and were NOT overwritten ` +
            `(${result.diverged.join(", ")}) — each was edited in the vault after the store last saw it; ` +
            `the store still holds its version. Recorded in the marker with how to resolve each, and retried every run`
          : undefined;

      const conflictWarning =
        result.conflicts.length > 0
          ? `${result.conflicts.length} mirror file(s) had uncommitted local edits and were NOT overwritten ` +
            `(${result.conflicts.join(", ")}) — the store still holds its version of each; commit or discard ` +
            `the edit. Recorded in the marker and retried every run`
          : undefined;

      const warning =
        [result.warning, conflictWarning, divergedWarning, commitRefusalWarning, danglingWarning, refusalWarning, claimedWarning, truncationWarning]
          .filter(Boolean)
          .join("; ") ||
        undefined;

      const reconciled: Extract<ReconcileResult, { ok: true }> = {
        ok: true,
        scanned: changed.length,
        written: result.written,
        deleted: result.deleted,
        stamped,
        conflicts: result.conflicts,
        diverged: result.diverged,
        refused: newConflicts,
        outstanding: nextState(newConflicts).conflicts,
        committed: result.committed,
        lastUpdatedAt: resolvedLastUpdatedAt,
      };
      if (warning) reconciled.warning = warning;
      return reconciled;
    }, { lockWaitSeconds, holder: "reconcile" });

    // The reveal warning is a publish status ("published to origin/main, but
    // ..."). A run that committed nothing published nothing, so it is dropped:
    // reporting it made a no-op run read as a publish failure (argus#776).
    // Bringing a stuck vault up is kb-sync's job, and it reports its own.
    const { value, revealWarning } = published;
    if (!value.ok || !value.committed || !revealWarning) return value;
    return { ...value, warning: value.warning ? `${value.warning}; ${revealWarning}` : revealWarning };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
