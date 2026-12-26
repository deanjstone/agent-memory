// One-time store migration to the v2 memory type enum (context#213).
//
//   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… \
//     pnpm exec tsx scripts/migrate-memory-types-v2.ts <map.tsv>            # dry run
//     pnpm exec tsx scripts/migrate-memory-types-v2.ts <map.tsv> --apply    # write
//
// <map.tsv> is cairn's .migrations/2026-09-30-memory-types-v2-map.tsv:
// old_path, old_stem, old_name, new_stem, new_type.
//
// Order, and why:
//   1. supabase/migrations/009 adds the v2 enum values. Postgres will not use a
//      value added in the same transaction, so it must be applied and committed
//      before this runs.
//   2. This script re-keys and re-types the rows (see migrateTypesV2Plan.ts).
//   3. cairn's vault PR merges; its sync then finds every key it expects.
//   4. supabase/migrations/010 drops the legacy values — it fails on any row
//      this script missed, which is the guard.
//
// Supabase only: D1 is not live (argus#367) and its 0004 migration maps rows
// by default; the cutover re-copies them from here anyway.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { planStoreMigration, type MapEntry, type StoreRow } from "./migrateTypesV2Plan.js";

const [mapPath, ...flags] = process.argv.slice(2);
if (!mapPath) {
  console.error("usage: migrate-memory-types-v2.ts <map.tsv> [--apply]");
  process.exit(2);
}
const apply = flags.includes("--apply");

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const supabase = createClient(url, serviceKey);

const map: MapEntry[] = readFileSync(mapPath, "utf8")
  .split("\n")
  .slice(1)
  .filter((line) => line.trim())
  .map((line) => {
    const [, oldStem, oldName, newStem, newType] = line.split("\t");
    return { oldStem, oldName, newStem, newType };
  });

const { data, error } = await supabase.from("memories").select("id,key,type,tags,deleted_at").limit(10_000);
if (error) {
  console.error(`read failed: ${error.message}`);
  process.exit(1);
}
const rows: StoreRow[] = data.map((r) => ({
  id: r.id,
  key: r.key,
  type: r.type,
  tags: r.tags ?? [],
  deleted: r.deleted_at !== null,
}));

const plan = planStoreMigration(rows, map);
const rekeys = plan.updates.filter((u) => u.toKey !== u.fromKey);
console.log(
  `rows ${rows.length}: ${plan.updates.length} to update (${rekeys.length} re-keyed), ` +
    `${plan.softDeletes.length} duplicate(s) soft-deleted, ` +
    `${plan.unmatched.length} unmatched legacy rows re-typed by default, ${plan.conflicts.length} conflict(s), ` +
    `${plan.untouched} untouched`
);
const byType = new Map<string, number>();
for (const u of plan.updates) byType.set(u.type, (byType.get(u.type) ?? 0) + 1);
console.log(`by new type: ${[...byType].map(([t, n]) => `${t} ${n}`).join(", ")}`);
for (const d of plan.softDeletes) console.log(`  duplicate: ${d.key} (soft-deleted; ${d.supersededBy} carries the memory)`);
for (const c of plan.conflicts) console.log(`  conflict: ${c.toKey} <- ${c.keys.join(", ")} (re-typed, not re-keyed)`);
if (plan.unmatched.length) console.log(`  unmatched: ${plan.unmatched.join(", ")}`);

if (!apply) {
  console.log("dry run — pass --apply to write");
  process.exit(0);
}

// Two phases so a chain of renames (a→b while b→c) can never trip the unique
// key constraint midway: park every re-keyed row on a key nothing else uses,
// then move each to its final key with its new type and tags.
for (const u of rekeys) {
  const { error: e } = await supabase.from("memories").update({ key: `__v2tmp__${u.id}` }).eq("id", u.id);
  if (e) {
    console.error(`park ${u.fromKey} failed: ${e.message} — stopping; parked rows keep __v2tmp__<id> keys`);
    process.exit(1);
  }
}
let failures = 0;
for (const u of plan.updates) {
  const { error: e } = await supabase.from("memories").update({ key: u.toKey, type: u.type, tags: u.tags }).eq("id", u.id);
  if (e) {
    failures++;
    console.error(`update ${u.fromKey} -> ${u.toKey} failed: ${e.message}`);
  }
}
// Soft-delete, never hard-delete: the twin stays recoverable by clearing deleted_at.
// Parked first so its tombstone cannot resolve to the winner's page (see StorePlan).
for (const d of plan.softDeletes) {
  const { error: e } = await supabase
    .from("memories")
    .update({ key: d.parkKey, deleted_at: new Date().toISOString() })
    .eq("id", d.id);
  if (e) {
    failures++;
    console.error(`soft-delete ${d.key} failed: ${e.message}`);
  }
}
console.log(failures ? `applied with ${failures} failure(s)` : "applied");
process.exit(failures ? 1 : 0);
