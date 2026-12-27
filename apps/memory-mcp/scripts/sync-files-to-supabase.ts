#!/usr/bin/env node
/**
 * sync-files-to-supabase.ts
 * SessionStart hook: syncs cairn vault memory *.md disk files → the memory store.
 *
 * Eliminates the dual-write requirement. Claude writes only to disk;
 * this script keeps the store current on every session start.
 *
 * The filename still says "supabase" because ~/.claude/settings.json's
 * SessionStart hook invokes it by that path on three machines; renaming it is a
 * live-config change, not a code change. Which backend it actually writes to is
 * memoryStore.ts's decision (argus#252) — Supabase unless MEMORY_WORKER_URL and
 * MEMORY_WORKER_TOKEN are both set, which they are not anywhere today.
 *
 * Env vars required (whichever pair is set — see scripts/memoryStore.ts):
 *   MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN         (Worker, post-cutover)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY        (remote)
 *   LOCAL_SUPABASE_URL + LOCAL_SUPABASE_SERVICE_ROLE_KEY  (local, preferred)
 *   CAIRN_VAULT_PATH  (optional override, defaults to ~/cairn)
 *   MEMORY_SYNC_DRY_RUN=1 (or --dry-run)  read and plan, write nothing
 *
 * One pass is two listings (live rows, tombstones) and a write per page whose
 * body changed, planned by syncFilesPlan.ts (argus#747, argus#749).
 */

import { createMemoryStore } from './memoryStore.js';
// Not ../src/utils/*.js: this directory compiles under rootDir "scripts" and
// deploy.sh installs dist/scripts/*.js flat, so these modules are compiled from
// their one source a second time, into siblings of this file
// (tsconfig.shared.json; argus#569, argus#570).
import { readFrontmatter } from './frontmatter.js';
import { loadEnvFile } from './envFile.js';
import { mirrorFileNameFor } from './mirrorFileName.js';
import { CAIRN_INDEX_FILE, memoryReadDirs, vaultPath } from './vaultPaths.js';
import { parseSyncPage, planSync, type SyncPage, type SyncWrite } from './syncFilesPlan.js';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, extname } from 'path';

loadEnvFile(new URL('../.env', import.meta.url));

const store = createMemoryStore(process.env);
if (!store) {
  process.exit(0); // silent — never block session start
}

const started = Date.now();
const dryRun = process.env.MEMORY_SYNC_DRY_RUN === '1' || process.argv.includes('--dry-run');
// The memory directory (ADR-009).
const MEMORY_DIRS = memoryReadDirs(vaultPath());
const SKIP_FILES = new Set([CAIRN_INDEX_FILE]);
// Far above PostgREST's 1000-row cap, so the cap is what bounds a listing and
// syncFilesPlan's LISTING_CAP check can see a truncated one.
const LISTING_LIMIT = 5000;
// Writes in flight at once. A pass normally writes a handful of pages; this
// bounds the rare pass that writes many.
const WRITE_CONCURRENCY = 8;

function collectFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) return [];
    if (extname(entry) !== '.md') return [];
    if (SKIP_FILES.has(entry)) return [];
    return [fullPath];
  });
}

function log(message: string): void {
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`[${new Date().toISOString()}] memory-sync (${store!.backend})${dryRun ? ' dry run' : ''}: ${message} in ${seconds}s`);
}

const pages: SyncPage[] = [];
for (const filePath of MEMORY_DIRS.flatMap(collectFiles)) {
  try {
    const page = parseSyncPage(
      filePath,
      readFrontmatter(readFileSync(filePath, 'utf8')),
      statSync(filePath).mtimeMs
    );
    if (page) pages.push(page);
  } catch (error) {
    console.error(`memory-sync: skipped unreadable ${filePath}: ${(error as Error).message}`);
  }
}

if (pages.length === 0) process.exit(0);

// Additions and updates only. This used to soft-delete every typed row whose
// key had no file in the MEMORY/ listing — which includes every memory filed
// outside it and every page whose `name` is not its row's key.
// On 2026-10-15 that tombstoned seven live memories, and the store→files
// reconciler deleted their files on the strength of it (argus#720). Retiring a
// row on absence is the reindex's job alone, gated by the reconciler's marker
// (ADR-006); a forget is memory_forget's.
let rows;
let tombstones;
try {
  [rows, tombstones] = await Promise.all([
    store.getAllMemories(LISTING_LIMIT),
    store.getTombstonedMemories(null, LISTING_LIMIT),
  ]);
} catch (error) {
  log(`0 upserted, 1 errors (listing failed: ${(error as Error).message})`);
  process.exit(0);
}

const plan = planSync({ pages, rows, tombstones, fileNameFor: mirrorFileNameFor });

let upserted = 0;
let errors = 0;
async function write(item: SyncWrite): Promise<void> {
  try {
    if (!dryRun) await store!.upsertMemory(item.key, item.content, item.tags, item.type, item.lifecycle);
    upserted++;
  } catch (error) {
    errors++;
    console.error(`memory-sync: ${item.change} ${item.key} failed: ${(error as Error).message}`);
  }
}
const queue = [...plan.writes];
await Promise.all(
  Array.from({ length: Math.min(WRITE_CONCURRENCY, queue.length) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) await write(item);
  })
);

const created = plan.writes.filter((w) => w.change === 'created').length;
const tombstoned = plan.skipped.filter((s) => s.reason === 'tombstoned').length;
const rowNewer = plan.skipped.filter((s) => s.reason === 'row-newer').length;
const untyped = plan.skipped.length - tombstoned - rowNewer;
log(
  `${upserted} upserted, ${errors} errors (${created} created, ${plan.unchanged} unchanged, ` +
    `${tombstoned} skipped as forgotten, ${untyped} skipped beside an untyped row, ` +
    `${rowNewer} skipped for a newer store row` +
    `${plan.createsHeld ? ', creates held: listing may be truncated' : ''})`
);
if (dryRun) {
  for (const w of plan.writes) console.log(`  would ${w.change === 'created' ? 'create' : 'update'} ${w.key} (${w.type})`);
  for (const s of plan.skipped) console.log(`  skip ${s.file} -> ${s.key} (${s.reason})`);
}

process.exit(0); // always exit 0 — never block session start
