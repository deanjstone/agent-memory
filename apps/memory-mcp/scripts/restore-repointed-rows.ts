// Rolls back the rows the link repoint wrote (memory-mcp#185), from the journal
// repoint-store-markdown-links.ts wrote before its first write, and the after-log
// of the updated_at each write left. Pure planning: restoreRepointedRowsPlan.ts.
//
//   pnpm run build:scripts
//   MEMORY_WORKER_URL=… MEMORY_WORKER_TOKEN=… \
//     node dist/scripts/restore-repointed-rows.js --journal <file>            # dry run (read-only, the default)
//     node dist/scripts/restore-repointed-rows.js --journal <file> --apply    # write
//
// Each restore is conditional on the updated_at the repoint left. A row edited
// since is skipped and reported, never overwritten.
//
// The Worker stamps content_hash from the restored body, so a row that had no
// hash before the repoint (null) gets the hash of its restored body. That is the
// one field the restore does not return to its prior value, and the dry run
// counts those rows.
import { existsSync, readFileSync } from "node:fs";
import { loadEnvFile } from "./envFile.js";
import { createMemoryStore } from "./memoryStore.js";
import { planRestore, type AppliedRow, type JournalRow } from "./restoreRepointedRowsPlan.js";

loadEnvFile(new URL("../.env", import.meta.url));

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const journalFlag = args.indexOf("--journal");
const journalPath = journalFlag === -1 ? undefined : args[journalFlag + 1];
if (!journalPath) {
  console.error("--journal <file> is required");
  process.exit(2);
}

const store = createMemoryStore(process.env);
if (store === null || store.backend !== "worker") {
  console.error("refusing to run: the Worker store is required; set MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN");
  process.exit(2);
}

const appliedPath = `${journalPath}.applied.jsonl`;
const journal = JSON.parse(readFileSync(journalPath, "utf8")) as JournalRow[];
const applied: AppliedRow[] = existsSync(appliedPath)
  ? readFileSync(appliedPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as AppliedRow)
  : [];

const writes = planRestore(journal, applied);
const nullHashRows = writes.filter((write) => journal.find((row) => row.key === write.key)?.contentHash === null).length;
console.log(
  `journal rows ${journal.length}; written by the repoint ${applied.length}; to restore ${writes.length}\n` +
    `  of which had no content_hash before the repoint (the restore stamps one): ${nullHashRows}`
);

if (!apply) {
  console.log("\ndry run (read-only) — pass --apply to restore");
  process.exit(0);
}

let restored = 0;
const skipped: string[] = [];
const failed: string[] = [];
for (const write of writes) {
  try {
    const result = await store.repointMemoryContentIfUnchanged(write.key, write.expectedUpdatedAt, write.content);
    if (result === null) skipped.push(write.key);
    else restored++;
  } catch (error) {
    failed.push(`${write.key}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(`\nrestored: ${restored} of ${writes.length} row(s)`);
if (skipped.length) console.log(`skipped, changed since the repoint: ${skipped.join(", ")}`);
for (const f of failed) console.error(`failed: ${f}`);
process.exit(failed.length ? 1 : 0);
