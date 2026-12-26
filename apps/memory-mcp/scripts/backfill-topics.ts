// One-off store backfill: set each row's `topics` from its vault page's
// `topics:` frontmatter (argus#1048). Rules and reporting: backfillTopicsPlan.ts.
//
//   pnpm run build:scripts
//   node dist/scripts/backfill-topics.js                 # dry run (reads only)
//   node dist/scripts/backfill-topics.js --samples 10    # …with 10 sample writes
//   node dist/scripts/backfill-topics.js --apply         # write
//
// Needs migration 0007 applied to the Worker's D1 first, and MEMORY_WORKER_URL
// plus MEMORY_WORKER_TOKEN (the full token: setMemoryTopics is not in the
// read-only tier). The vault is read from CAIRN_VAULT_PATH (default ~/cairn),
// read-only. A dry run makes one POST, /api/getAllMemories, and no write.
//
// What a write changes: the row's `topics`, through POST /api/setMemoryTopics,
// which touches no other column, so updated_at and the content hash stay put and
// the store→files reconciler has nothing to stage. Re-running is safe: a row
// already holding its page's topics is skipped.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
// Siblings at runtime, not ../src/utils/*.js: see sync-files-to-supabase.ts.
import { loadEnvFile } from "./envFile.js";
import { readFrontmatter } from "./frontmatter.js";
import { mirrorFileNameFor } from "./mirrorFileName.js";
import { memoryReadDirs, vaultPath } from "./vaultPaths.js";
import { planTopicBackfill, type BackfillPage, type BackfillRow } from "./backfillTopicsPlan.js";

loadEnvFile(new URL("../.env", import.meta.url));

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const samplesFlag = args.indexOf("--samples");
const samples = samplesFlag === -1 ? 0 : Number(args[samplesFlag + 1] ?? 5);
const STORE_LIMIT = 5000;

const baseUrl = process.env.MEMORY_WORKER_URL?.trim().replace(/\/+$/, "");
const token = process.env.MEMORY_WORKER_TOKEN?.trim();
if (!baseUrl || !token) {
  console.error("MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN are required");
  process.exit(2);
}

async function call<T>(op: string, payload: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}/api/${op}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`${op} failed: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const vault = vaultPath();
const pages: BackfillPage[] = [];
for (const dir of memoryReadDirs(vault)) {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((file) => file.endsWith(".md"));
  } catch {
    continue;
  }
  for (const file of entries) {
    const frontmatter = readFrontmatter(readFileSync(join(dir, file), "utf8"));
    const stem = file.replace(/\.md$/, "");
    const listed = frontmatter.list("topics");
    const topics = listed.length > 0 ? listed : [frontmatter.scalar("topic") ?? ""];
    pages.push({ stem, name: frontmatter.scalar("name") || stem, topics });
  }
}

const stored = await call<{ key: string; type: string | null; topics?: string[] | null }[]>("getAllMemories", {
  limit: STORE_LIMIT,
});
if (stored.length >= STORE_LIMIT) {
  console.error(`the store returned ${stored.length} rows, the listing cap; raise STORE_LIMIT before running`);
  process.exit(2);
}
const rows: BackfillRow[] = stored.map((row) => ({ key: row.key, type: row.type, topics: row.topics ?? null }));

const plan = planTopicBackfill(rows, pages, (type, key) => mirrorFileNameFor(type, key).replace(/\.md$/, ""));

console.log(`${apply ? "APPLY" : "DRY RUN"}: ${rows.length} rows, ${pages.length} pages`);
console.log(`  to write:            ${plan.writes.length}`);
console.log(`  already in step:     ${plan.unchanged}`);
console.log(`  untyped rows:        ${plan.untypedRows} (no page by design)`);
console.log(`  rows with no page:   ${plan.rowsWithoutPage.length}`);
console.log(`  pages with no row:   ${plan.pagesWithoutRow.length}`);
console.log(`  pages w/o topics:    ${plan.pagesWithoutTopics.length}`);
console.log(`  invalid slugs dropped: ${plan.droppedSlugs.length}`);
for (const write of plan.writes.slice(0, samples)) console.log(`  sample: ${write.key} -> ${write.topics.join(", ")}`);

if (apply) {
  let failed = 0;
  for (const write of plan.writes) {
    try {
      await call("setMemoryTopics", write);
    } catch (error) {
      failed += 1;
      console.error(`  failed ${write.key}: ${(error as Error).message}`);
    }
  }
  console.log(`written ${plan.writes.length - failed}, failed ${failed}`);
  if (failed > 0) process.exit(1);
}
