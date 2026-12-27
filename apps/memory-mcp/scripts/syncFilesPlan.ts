// Plans one pass of the SessionStart files→store sync (sync-files-to-supabase).
// Pure: pages, live rows and tombstones in, the writes to make out. The I/O
// lives in sync-files-to-supabase.ts.
//
// The sync used to upsert every page under its frontmatter `name`, with no
// `type`, one round-trip at a time. That did three things wrong (argus#747,
// argus#749):
//   - A page whose `name` is not its typed row's key became an untyped
//     duplicate row, refreshed on every session start.
//   - An upsert clears `deleted_at`, so a page still on disk after a
//     memory_forget brought its row back the next session.
//   - ~80 sequential upserts took ~160 s, so the 10 s hook never finished.
//
// A page is matched to its row by the reindex's rule (contextReindex.ts), which
// is the mirror's own file-name rule: a typed row claims the page whose stem or
// `name` equals mirrorFileNameFor(type, key), or equals the key itself for a
// page migrated before that naming. Only a changed body is written, and only
// when the page is at least as new as its row: a row updated after the page was
// last written has a memory update the mirror has not published yet, and writing
// the older page back would undo it silently (agent-memory#23).
//
// Imports nothing at runtime: the mirror's rule and the frontmatter reader are
// passed in, so this module loads the same way from the source tree (tests) and
// from the flat runtime directory (deploy.sh), where those modules are siblings.
import { MEMORY_TYPE_VALUES, type MemoryLifecycle, type MemoryType } from "./memoryStore.js";

const MEMORY_TYPES = new Set<string>(MEMORY_TYPE_VALUES);

// PostgREST caps every response at 1000 rows (Supabase `max_rows`), whatever
// limit is asked for. A listing that long may be missing rows.
export const LISTING_CAP = 1000;

export interface SyncPage {
  // As given by the caller, for reporting.
  file: string;
  // Filename stem, lower-cased. A new row is keyed on it: it round-trips
  // through the mirror's rule, so the row matches its own page next run.
  stem: string;
  // Frontmatter `name`, lower-cased, or the stem when absent.
  name: string;
  type: MemoryType;
  body: string;
  critical: boolean;
  lifecycle: MemoryLifecycle;
  // File mtime, the last time the page was written (by the mirror or an edit).
  modifiedAtMs: number;
}

export interface SyncRow {
  key: string;
  type: MemoryType | null;
  content: string;
  tags: string[];
  lifecycle?: MemoryLifecycle;
  // Set by the store; absent or unparseable on older listings, which lets the
  // page win as before.
  updated_at?: string;
}

export interface SyncTombstone {
  key: string;
  type: MemoryType | null;
}

export interface SyncWrite {
  key: string;
  content: string;
  tags: string[];
  type: MemoryType;
  lifecycle: MemoryLifecycle;
  change: "updated" | "created";
}

export interface SyncSkip {
  file: string;
  key: string;
  // tombstoned:  the page belongs to a forgotten key. Writing it would undo
  //              the forget.
  // untyped-row: a live untyped row already holds the page's stem or name.
  //              Writing would refresh or retype it; argus#742 decides its
  //              fate, not a session start.
  // row-newer:   the store row was updated after the page was last written, so
  //              the page is a publish still in flight (or stale). Writing it
  //              would overwrite the newer memory (agent-memory#23).
  reason: "tombstoned" | "untyped-row" | "row-newer";
}

export interface SyncPlan {
  writes: SyncWrite[];
  unchanged: number;
  skipped: SyncSkip[];
  // True when a listing may have been truncated, so no row was created.
  createsHeld: boolean;
}

export interface SyncInput {
  pages: SyncPage[];
  rows: SyncRow[];
  tombstones: SyncTombstone[];
  // The mirror's file-name rule, src/utils/mirrorFileName.ts.
  fileNameFor: (type: string, key: string) => string;
}

interface FrontmatterLike {
  scalar(key: string): string | null | undefined;
  body: string;
}

// A page the sync may write, or null. A page without a v2 memory `type` is
// never synced: it has no typed row to match, and syncing it could only create
// an untyped one.
export function parseSyncPage(file: string, frontmatter: FrontmatterLike, modifiedAtMs: number): SyncPage | null {
  const type = frontmatter.scalar("type");
  if (!type || !MEMORY_TYPES.has(type)) return null;
  const body = frontmatter.body.trim();
  if (!body) return null;
  const base = file.split("/").pop() ?? file;
  const stem = base.replace(/\.md$/, "").toLowerCase();
  return {
    file,
    stem,
    name: (frontmatter.scalar("name") || stem).toLowerCase(),
    type: type as MemoryType,
    body,
    critical: frontmatter.scalar("critical") === "true",
    lifecycle: {
      status: frontmatter.scalar("status"),
      stale_after: frontmatter.scalar("stale_after"),
      superseded_by: frontmatter.scalar("superseded_by"),
      superseded_at: frontmatter.scalar("superseded_at"),
    },
    modifiedAtMs,
  };
}

// Compared as instants: the store's timestamps are not guaranteed to share one
// textual format (Supabase's `+00:00` vs D1's `Z`). Missing or unparseable is 0,
// so an old row never blocks a page write.
function rowUpdatedAtMs(row: SyncRow): number {
  if (!row.updated_at) return 0;
  const ms = Date.parse(row.updated_at);
  return Number.isNaN(ms) ? 0 : ms;
}

export function planSync(input: SyncInput): SyncPlan {
  const { pages, rows, tombstones, fileNameFor } = input;

  // A page is findable under its stem and its `name`; the stem wins a clash.
  const byIdentity = new Map<string, SyncPage>();
  for (const page of pages) byIdentity.set(page.stem, page);
  for (const page of pages) if (!byIdentity.has(page.name)) byIdentity.set(page.name, page);

  const expectedName = (key: string, type: MemoryType | null) =>
    type ? fileNameFor(type, key).replace(/\.md$/, "") : null;
  // A typed key claims its mirror's name, then the key itself (argus#380). An
  // untyped key never had a mirror, so it can only collide on the key.
  const pageFor = (key: string, type: MemoryType | null) => {
    const name = expectedName(key, type);
    return (name ? byIdentity.get(name) : undefined) ?? byIdentity.get(key);
  };

  const writes: SyncWrite[] = [];
  const skipped: SyncSkip[] = [];
  const claimed = new Set<SyncPage>();
  let unchanged = 0;

  for (const row of rows) {
    if (!row.type) continue;
    const page = pageFor(row.key, row.type);
    if (!page || claimed.has(page)) continue;
    claimed.add(page);
    const lifecycleMatches =
      (page.lifecycle.status ?? null) === (row.lifecycle?.status ?? null) &&
      (page.lifecycle.stale_after ?? null) === (row.lifecycle?.stale_after ?? null) &&
      (page.lifecycle.superseded_by ?? null) === (row.lifecycle?.superseded_by ?? null) &&
      (page.lifecycle.superseded_at ?? null) === (row.lifecycle?.superseded_at ?? null);
    if (page.body === row.content.trim() && lifecycleMatches) {
      unchanged += 1;
      continue;
    }
    // The row changed after the page was last written: the mirror has not
    // published the newer store memory yet, so the page must not overwrite it.
    if (rowUpdatedAtMs(row) > page.modifiedAtMs) {
      skipped.push({ file: page.file, key: row.key, reason: "row-newer" });
      continue;
    }
    writes.push({ key: row.key, content: page.body, tags: row.tags, type: page.type, lifecycle: page.lifecycle, change: "updated" });
  }

  for (const tomb of tombstones) {
    const page = pageFor(tomb.key, tomb.type);
    if (!page || claimed.has(page)) continue;
    claimed.add(page);
    skipped.push({ file: page.file, key: tomb.key, reason: "tombstoned" });
  }

  for (const row of rows) {
    if (row.type) continue;
    const page = byIdentity.get(row.key);
    if (!page || claimed.has(page)) continue;
    claimed.add(page);
    skipped.push({ file: page.file, key: row.key, reason: "untyped-row" });
  }

  const createsHeld = rows.length >= LISTING_CAP || tombstones.length >= LISTING_CAP;
  if (!createsHeld) {
    for (const page of pages) {
      if (claimed.has(page)) continue;
      claimed.add(page);
      writes.push({
        key: page.stem,
        content: page.body,
        tags: [page.type, ...(page.critical ? ["critical"] : [])],
        type: page.type,
        lifecycle: page.lifecycle,
        change: "created",
      });
    }
  }

  return { writes, unchanged, skipped, createsHeld };
}
