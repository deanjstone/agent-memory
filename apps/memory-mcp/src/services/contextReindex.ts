// Files→store reindex (context#174 section D) — the rebuild that makes the
// store droppable.
//
// This is NOT contextImport.ts and it is NOT the reconciler.
//
//   contextImport.ts  incremental, mtime-keyed, additions-only. A sync.
//   contextReconciler store→files. Writes files, deletes only on a tombstone.
//   this file          files→store. Rebuilds rows from disk, deletes on absence.
//
// context#160 required "drop the store, rebuild from disk, no loss" as an
// acceptance test, and an additions-only pass cannot satisfy it: a row whose
// file is gone would survive every rebuild forever. So this leg deletes.
//
// ── Direction asymmetry (ADR-006) ────────────────────────────────────────────
//
// The two legs do NOT have symmetric deletion rights, and the asymmetry is the
// whole safety argument:
//
//   files→store (here)   MAY delete a row whose file is absent.
//   store→files (recon)  may create a file, but must NEVER delete one on
//                        absence. Only an explicit `deleted_at` tombstone
//                        authorises removing a file.
//
// Disk is reconstructible from git; a deleted vault file with no commit is not.
// So a store defect must not be able to cascade into vault-wide file loss,
// while a disk state that legitimately lost a file should be able to retire the
// row. That is why absence means something here and nothing there.
//
// ── The handshake (context#160) ──────────────────────────────────────────────
//
// Absence alone is still not enough here either. A memory written through the
// Worker — apps/vault-agent, or any non-stdio client — exists as a row before
// the reconciler has ever had a chance to put it on disk. Its file is
// legitimately absent, and a naive absence-delete would destroy it in the
// window between the two runs.
//
// The reconciler's durable marker closes that window. It records
// `reconciledKeys`: the rows it has actually processed. A row may be
// absence-deleted here ONLY if it appears there — meaning the store→files leg
// has already had its turn and still produced no file.
//
// A missing, unreadable or malformed marker yields an empty set and therefore
// zero deletions. Failing closed is deliberate: the failure mode of deleting
// too little is a stale row, and the failure mode of deleting too much is lost
// memory.
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  CAIRN_RECONCILE_STATE_FILE,
  CAIRN_RECONCILE_STORE_LIMIT,
  MEMORY_TYPE_VALUES,
} from "../constants.js";
import { contextVaultPath, mirrorFileNameFor } from "./contextMirror.js";
import { readFrontmatter } from "../utils/frontmatter.js";
import { normalizeTopics } from "../utils/topics.js";
import type { Memory, MemoryLifecycle, MemoryType } from "../types.js";

const execFileAsync = promisify(execFile);

const MEMORY_TYPES = new Set<string>(MEMORY_TYPE_VALUES);

// Only what the rebuild needs. Narrower than MemoryService on purpose: it reads
// every row, writes rows, and retires rows. It must not be able to search.
export interface ReindexStore {
  getAllMemories(limit?: number): Promise<Memory[]>;
  upsertMemory(
    key: string,
    content: string,
    tags: string[],
    type?: MemoryType,
    appliesTo?: string[],
    topics?: string[],
    lifecycle?: MemoryLifecycle
  ): Promise<Memory>;
  deleteMemory(key: string): Promise<{ key: string; type: MemoryType | null } | null>;
}

export interface ReindexPage {
  // Vault-relative, posix.
  path: string;
  // Filename stem. This is the rebuild's identity for the page, because it is
  // the only form that round-trips through the mirror's own naming rule:
  // fileNameFor(type, stem) returns the same stem back. See `identityFor`.
  stem: string;
  // Frontmatter `name`. ADR-006's lookup key, and it survives the file being
  // moved — but it is NOT reliably equal to the stem. Measured on the live
  // vault 2026-09-12: 12 of 40 memory pages disagree, a known and separately
  // tracked hyphen-versus-underscore drift
  // (`example_page_name_mismatch.md`). Both forms are
  // therefore accepted when matching an existing row, and neither is repaired
  // here — that drift is not this ticket's to fix.
  name: string;
  type: MemoryType;
  body: string;
  // The page's `topics:` frontmatter (or its older single `topic:`), normalised.
  // Empty when it states none, which the store write reads as "keep what is stored".
  topics: string[];
  status?: string | null;
  stale_after?: string | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

export type ReindexResult =
  | {
      ok: true;
      // Every markdown page git knows about, before classification.
      scanned: number;
      // Of those, the ones carrying a memory-enum `type`.
      classified: number;
      // Rows created or refreshed from a file.
      upserted: number;
      // Rows already matching their file's body.
      unchanged: number;
      // Rows retired because their file is absent AND the marker cleared them.
      deleted: string[];
      // Rows whose file is absent but which the marker has NOT cleared, so they
      // were left alone. Never silently empty — this is the handshake working.
      heldForReconciler: string[];
      // Rows with no `type`. They never had a mirror file, so absence tells us
      // nothing about them and they are exempt from deletion entirely.
      untypedRows: number;
      dryRun: boolean;
      warning?: string;
    }
  | { ok: false; error: string };

// Every markdown page git tracks or would track, gitignore-respecting.
//
// This is what closes context#174's flat-`readdir` gap. contextImport.ts reads
// one level of the memory directory, so 20 files under sessions/ and 2 under staged/ are
// invisible to it — invisible as an accident of scan depth rather than as a
// decision. Here they are seen and then excluded by the classifier, because
// none of them carries a memory-enum `type`. Measured 2026-09-12: 40 of 45
// top-level pages classify as memory, and 0 of 370 nested ones do. The
// exclusion is therefore stated rather than inherited from the scan shape.
//
// `-co --exclude-standard` is also what keeps the 101 Syncthing backups under
// .stversions/ out. They carry real memory types and would otherwise rebuild as
// phantom rows (context#154).
async function trackedMarkdown(root: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root, "ls-files", "-z", "-co", "--exclude-standard", "--", "*.md"],
      { maxBuffer: 32 * 1024 * 1024 }
    );
    return stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

export async function collectMemoryPages(root: string): Promise<ReindexPage[] | null> {
  const rels = await trackedMarkdown(root);
  if (rels === null) return null;

  const pages: ReindexPage[] = [];
  for (const rel of rels) {
    const raw = await readFile(path.join(root, rel), "utf8").catch(() => null);
    if (raw === null) continue; // listed by `-o` then removed underneath us
    const fm = readFrontmatter(raw);
    const type = fm.scalar("type");
    const body = fm.body.trim();
    if (!type || !MEMORY_TYPES.has(type)) continue;
    if (!body) continue;
    // Fall back to the filename stem: every page the mirror wrote has `name`
    // equal to its stem, and a hand-created page without one still needs a
    // stable identity to rebuild against.
    const stem = path.basename(rel).replace(/\.md$/, "");
    const listed = fm.list("topics");
    const topics = normalizeTopics(listed.length > 0 ? listed : [fm.scalar("topic") ?? ""]);
    pages.push({
      path: rel,
      stem,
      name: fm.scalar("name") || stem,
      type: type as MemoryType,
      body,
      topics,
      status: fm.scalar("status"),
      stale_after: fm.scalar("stale_after"),
      superseded_by: fm.scalar("superseded_by"),
      superseded_at: fm.scalar("superseded_at"),
    });
  }
  return pages;
}

// undefined, not [], when the page states no topics: the store write then keeps
// the stored ones instead of clearing them (argus#1048).
function topicsOf(page: ReindexPage): string[] | undefined {
  return page.topics.length > 0 ? page.topics : undefined;
}

// The frontmatter `name` a row's mirror file would carry. Derived through the
// mirror's own filename rule rather than reimplemented, so the two cannot drift
// — `slugify` is lossy, and guessing its inverse is how a rebuild starts
// creating duplicate rows beside the ones it meant to update.
function expectedNameFor(row: Memory): string | null {
  if (!row.type) return null;
  return mirrorFileNameFor(row.type, row.key).replace(/\.md$/, "");
}

interface MarkerShape {
  reconciledKeys: string[];
}

// The reconciler's durable marker. Any failure to read or parse it yields an
// empty key set, which disables absence-deletion for this run. See the header:
// no marker means no deletions, never "delete freely".
export async function loadReconciledKeys(root: string): Promise<{ keys: Set<string>; ok: boolean }> {
  const filePath = process.env.CAIRN_RECONCILE_STATE_FILE ?? path.join(root, CAIRN_RECONCILE_STATE_FILE);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<MarkerShape>;
    if (!Array.isArray(parsed.reconciledKeys)) return { keys: new Set(), ok: false };
    return { keys: new Set(parsed.reconciledKeys.filter((k) => typeof k === "string")), ok: true };
  } catch {
    return { keys: new Set(), ok: false };
  }
}

export async function reindexFromDisk(opts: {
  store: ReindexStore;
  // Report what would change without touching the store. The acceptance test
  // and CI both run this way.
  dryRun?: boolean;
  storeLimit?: number;
}): Promise<ReindexResult> {
  const { store, dryRun = false, storeLimit = CAIRN_RECONCILE_STORE_LIMIT } = opts;
  const root = contextVaultPath();

  const pages = await collectMemoryPages(root);
  if (pages === null) return { ok: false, error: `not a git repository: ${root}` };

  const scanned = (await trackedMarkdown(root))?.length ?? 0;

  // Pages are findable under BOTH their stem and their frontmatter `name`,
  // because 12 of the vault's 40 memory pages disagree between the two. A row
  // is matched by whichever form it resolves to; a page is only ever *created*
  // under its stem, so the rebuild converges instead of oscillating.
  //
  // Matching on one form alone was a real bug caught by the acceptance test
  // rather than by review: keying new rows on `name` while matching existing
  // ones through the mirror's slugify rule made every hyphenated page a row
  // that deleted and recreated itself on each run. Net-neutral by luck, and
  // 128 unnecessary deletions per run.
  const byIdentity = new Map<string, ReindexPage>();
  const duplicates: string[] = [];
  for (const page of pages) {
    if (byIdentity.has(page.stem)) duplicates.push(page.path);
    byIdentity.set(page.stem, page);
    if (page.name !== page.stem && !byIdentity.has(page.name)) byIdentity.set(page.name, page);
  }

  const rows = await store.getAllMemories(storeLimit);
  const { keys: reconciledKeys, ok: markerOk } = await loadReconciledKeys(root);

  let upserted = 0;
  let unchanged = 0;
  let untypedRows = 0;
  const deleted: string[] = [];
  const heldForReconciler: string[] = [];
  const claimed = new Set<string>();

  for (const row of rows) {
    const name = expectedNameFor(row);
    if (name === null) {
      // No type means no mirror file was ever written for it, so its absence
      // from disk is not evidence of anything. Exempt, not held.
      untypedRows += 1;
      continue;
    }
    const page = byIdentity.get(name) ?? byIdentity.get(row.key);
    if (page) {
      claimed.add(page.stem);
      const lifecycleChanged =
        (page.status ?? null) !== (row.status ?? null) ||
        (page.stale_after ?? null) !== (row.stale_after ?? null) ||
        (page.superseded_by ?? null) !== (row.superseded_by ?? null) ||
        (page.superseded_at ?? null) !== (row.superseded_at ?? null);
      if (page.body.trim() === row.content.trim() && !lifecycleChanged) {
        unchanged += 1;
      } else {
        if (!dryRun) await store.upsertMemory(row.key, page.body, row.tags, page.type, undefined, topicsOf(page), {
          status: page.status as Memory["status"],
          stale_after: page.stale_after,
          superseded_by: page.superseded_by,
          superseded_at: page.superseded_at,
        });
        upserted += 1;
      }
      continue;
    }
    // File absent. Only the marker can authorise retiring the row.
    if (reconciledKeys.has(row.key)) {
      if (!dryRun) await store.deleteMemory(row.key);
      deleted.push(row.key);
    } else {
      heldForReconciler.push(row.key);
    }
  }

  // Files with no row at all — the rebuild case. Key on the page's *stem*, not
  // its frontmatter `name`. The stem round-trips through the mirror's rule
  // (fileNameFor(type, stem) yields the same stem, since it already carries the
  // `<type>_` prefix), so the row this creates will match its own file on the
  // next run. A hyphenated `name` would not, and the row would churn forever.
  const seen = new Set<string>();
  for (const page of byIdentity.values()) {
    if (claimed.has(page.stem) || seen.has(page.stem)) continue;
    seen.add(page.stem);
    if (!dryRun) await store.upsertMemory(page.stem, page.body, [page.type], page.type, undefined, topicsOf(page), {
      status: page.status as Memory["status"],
      stale_after: page.stale_after,
      superseded_by: page.superseded_by,
      superseded_at: page.superseded_at,
    });
    upserted += 1;
  }

  const notes: string[] = [];
  // Only worth saying when it actually suppressed something. A missing marker
  // with no absent rows has cost nothing, and a warning that fires on every
  // clean run is one that stops being read.
  if (!markerOk && heldForReconciler.length > 0) {
    notes.push(
      `no readable reconciler marker — absence-deletion disabled this run, ${heldForReconciler.length} row(s) held`
    );
  }
  if (duplicates.length > 0) {
    notes.push(`${duplicates.length} page(s) share a frontmatter name: ${duplicates.slice(0, 5).join(", ")}`);
  }

  const reindexed: Extract<ReindexResult, { ok: true }> = {
    ok: true,
    scanned,
    classified: pages.length,
    upserted,
    unchanged,
    deleted,
    heldForReconciler,
    untypedRows,
    dryRun,
  };
  if (notes.length > 0) reindexed.warning = notes.join("; ");
  return reindexed;
}
