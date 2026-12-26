#!/usr/bin/env node
/**
 * reindex.ts
 * Files→store rebuild (context#174 section D, ADR-006).
 *
 * The reindex exists to make the store droppable: the acceptance test
 * context#160 set is "drop the store, rebuild from disk, no loss". It reads
 * every classified memory page in the vault and reconciles the store to it,
 * including retiring rows whose file is gone.
 *
 * Explicitly NOT continuous convergence. It runs when invoked and not
 * otherwise. A second writer racing the first is how the drift this repairs
 * arose in the first place, so there is no timer and no hook for it.
 *
 * Usage:
 *   pnpm run reindex --dry-run              report only, touch nothing
 *   pnpm run reindex                        rebuild the configured backend
 *   pnpm run reindex --scratch /tmp/s.json  rebuild a throwaway JSON store
 *
 * `--scratch` is what makes the acceptance test cheap enough for CI: it needs
 * no Supabase, no Worker, no credentials and no network. Point it at a path
 * that does not exist and you have literally dropped the store.
 *
 * Env vars:
 *   MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN  route through the Worker (both or neither)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (or the LOCAL_* pair) otherwise
 *   CAIRN_VAULT_PATH                       optional override, defaults to ~/cairn
 *   CAIRN_RECONCILE_STATE_FILE             optional override of the durable marker
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { selectMemoryService } from "./services/backendSelection.js";
import { reindexFromDisk, type ReindexStore } from "./services/contextReindex.js";
import type { Memory, MemoryType } from "./types.js";
import { loadEnvFile } from "./utils/envFile.js";

loadEnvFile(new URL("../.env", import.meta.url));

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const scratchAt = argv.indexOf("--scratch");
const scratchPath = scratchAt === -1 ? null : argv[scratchAt + 1];

if (scratchAt !== -1 && !scratchPath) {
  console.error("reindex: --scratch needs a path");
  process.exit(2);
}

// A store that is a JSON file. Enough surface for the rebuild and nothing else,
// which is the point: the acceptance test should exercise the reindex, not a
// database driver.
function createScratchStore(path: string): ReindexStore & { size(): number } {
  let rows: Memory[] = [];
  try {
    rows = JSON.parse(readFileSync(path, "utf8")) as Memory[];
  } catch {
    rows = []; // no file is a dropped store, which is the interesting case
  }
  const flush = () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(rows, null, 2), "utf8");
  };
  return {
    size: () => rows.length,
    async getAllMemories() {
      return rows;
    },
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType) {
      const now = new Date().toISOString();
      const existing = rows.find((r) => r.key === key);
      const row: Memory = existing
        ? { ...existing, content, tags, type: type ?? existing.type, updated_at: now }
        : { id: key, key, content, tags, type: type ?? null, created_at: now, updated_at: now };
      rows = [...rows.filter((r) => r.key !== key), row];
      flush();
      return row;
    },
    async deleteMemory(key: string) {
      const hit = rows.find((r) => r.key === key);
      if (!hit) return null;
      rows = rows.filter((r) => r.key !== key);
      flush();
      return { key: hit.key, type: hit.type };
    },
  };
}

const { service: store, description: backendLabel }: { service: ReindexStore; description: string } =
  scratchPath
    ? { service: createScratchStore(scratchPath), description: `scratch:${scratchPath}` }
    : selectMemoryService(process.env);

const stamp = new Date().toISOString();
const result = await reindexFromDisk({ store, dryRun });

if (!result.ok) {
  console.error(`[${stamp}] memory-reindex: FAILED (${backendLabel}) — ${result.error}`);
  process.exit(1);
}

const parts = [
  `${result.scanned} page(s) scanned`,
  `${result.classified} classified`,
  `${result.upserted} upserted`,
  `${result.unchanged} unchanged`,
  `${result.deleted.length} deleted`,
  `${result.heldForReconciler.length} held`,
  `${result.untypedRows} untyped row(s) exempt`,
];
console.log(`[${stamp}] memory-reindex${result.dryRun ? " (dry run)" : ""}: ${parts.join(", ")} (${backendLabel})`);

if (result.deleted.length > 0) {
  console.log(`  retired: ${result.deleted.join(", ")}`);
}
if (result.heldForReconciler.length > 0) {
  console.log(
    `  held for the reconciler (absent from disk, not yet in its marker): ${result.heldForReconciler.join(", ")}`
  );
}
if (result.warning) console.warn(`[${stamp}] memory-reindex: ${result.warning}`);

// Unlike reconcile.ts this is not hook-driven, so a failure should be loud and
// a CI step should be able to gate on it.
process.exit(0);
