#!/usr/bin/env -S npx tsx
// One-shot migration: Supabase `memories` (claude-memory project) -> the real
// D1 database + Vectorize index provisioned for argus-memory-mcp (argus#252
// live-provisioning phase). One-shot, not windowed — see spec argus#252's
// Data Migration section. Safe to re-run for the D1/FTS5 side (INSERT OR
// REPLACE keyed by id); re-running re-embeds and re-upserts every row's
// vector too, which is wasteful but not incorrect (Vectorize upsert is
// idempotent per id).
//
// It also retires D1 rows that are no longer live in Supabase (argus#704):
// soft-deleted in D1 with the source's own tombstone time, and their vectors
// re-upserted with `deleted: true` so the Worker's filtered vector query
// skips them.
//
// Mirrors apps/watchtower/scripts/migrate-to-d1.ts's proven pattern: D1
// writes go through `wrangler d1 execute --remote` (this machine's
// already-authenticated wrangler OAuth session), not the D1 REST API
// directly, since the account's available Cloudflare API tokens are scoped
// for Pages/Workers deploy only. Vectorize writes go through
// `wrangler vectorize upsert --file=<ndjson>` for the same reason.
//
// Embedding generation is the one piece that needs a Cloudflare API token
// with Workers AI run access — CLOUDFLARE_API_TOKEN below must be scoped for
// that (confirmed during this phase that the account's existing
// Pages/Workers-deploy-scoped token does NOT have this — mint a dedicated
// one, store it in Bitwarden, before running this for real).
//
// Required env:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (claude-memory project, read-only use)
//   CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN  (Workers AI run scope)
//   D1_DATABASE_NAME                          (argus-memory-mcp)
//   VECTORIZE_INDEX_NAME                      (argus-memory-mcp)
//   WRANGLER_CONFIG_PATH                      (a wrangler config whose
//     d1_databases entry has the *real* database_id — see this phase's plan
//     doc for why; the tracked wrangler.jsonc's own ID is used directly once
//     merged, but this script works against a throwaway config until then)

import { createClient } from "@supabase/supabase-js";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildFtsInsert,
  buildMemoriesInsert,
  buildRetireStale,
  listAllVectorIds,
  parseVectorListPage,
  planStaleRetirement,
  vectorLine,
  waitFor,
  wranglerEnv,
  type DestLiveRow,
  type SourceMemoryRow,
} from "./migrateToD1Plan.js";
import { parseD1ExecuteJson, verifyMigration } from "./verify.js";

const execFileAsync = promisify(execFile);
const WRANGLER_ENV = wranglerEnv(process.env);

const SUPABASE_URL = requireEnv("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const CLOUDFLARE_ACCOUNT_ID = requireEnv("CLOUDFLARE_ACCOUNT_ID");
const CLOUDFLARE_API_TOKEN = requireEnv("CLOUDFLARE_API_TOKEN");
const D1_DATABASE_NAME = requireEnv("D1_DATABASE_NAME");
const VECTORIZE_INDEX_NAME = requireEnv("VECTORIZE_INDEX_NAME");
const WRANGLER_CONFIG_PATH = requireEnv("WRANGLER_CONFIG_PATH");

const READ_PAGE_SIZE = 1_000; // PostgREST's .range() cap — see watchtower's migrate-to-d1.ts for why
// memories.content can be up to 10,000 chars/row; a 50-row batch (500K chars)
// hit D1's "statement too long: SQLITE_TOOBIG" in practice. 10 keeps every
// statement comfortably under the limit even at max content length.
const ROWS_PER_D1_STATEMENT = 10;
const WORKERS_AI_MODEL = "@cf/baai/bge-base-en-v1.5"; // matches src/services/embedding.ts's Worker-side model
const SPOT_CHECK_SAMPLE_SIZE = Number.POSITIVE_INFINITY; // small table (~120 rows) — spot-check everything
const VECTOR_LIST_PAGE_SIZE = 1_000; // list-vectors' --count cap; its default page is far smaller
// Vectorize applies upserts asynchronously: wait up to 10 minutes for the
// index to show every expected id before the fail-closed verifier runs.
const VECTOR_WAIT = { attempts: 40, delayMs: 15_000 };

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

async function d1Execute(sqlOrFile: { command: string } | { file: string }): Promise<string> {
  const args = ["wrangler", "d1", "execute", D1_DATABASE_NAME, "--remote", "--json", "-c", WRANGLER_CONFIG_PATH];
  if ("command" in sqlOrFile) args.push("--command", sqlOrFile.command);
  else args.push("--file", sqlOrFile.file);
  const { stdout } = await execFileAsync("npx", args, { maxBuffer: 1024 * 1024 * 64, env: WRANGLER_ENV });
  return stdout;
}

async function vectorizeUpsert(filePath: string): Promise<void> {
  await execFileAsync(
    "npx",
    ["wrangler", "vectorize", "upsert", VECTORIZE_INDEX_NAME, "--file", filePath, "-c", WRANGLER_CONFIG_PATH],
    { maxBuffer: 1024 * 1024 * 64, env: WRANGLER_ENV },
  );
}

async function listVectorIds(): Promise<Set<string>> {
  return listAllVectorIds(async (cursor) => {
    const args = ["wrangler", "vectorize", "list-vectors", VECTORIZE_INDEX_NAME, "--json"];
    args.push("--count", String(VECTOR_LIST_PAGE_SIZE), "-c", WRANGLER_CONFIG_PATH);
    if (cursor) args.push("--cursor", cursor);
    const { stdout } = await execFileAsync("npx", args, { maxBuffer: 1024 * 1024 * 64, env: WRANGLER_ENV });
    return parseVectorListPage(stdout);
  });
}

async function readAllFromSupabase(): Promise<SourceMemoryRow[]> {
  const all: SourceMemoryRow[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("memories")
      .select("id, key, content, tags, type, created_at, updated_at, content_hash, applies_to")
      .is("deleted_at", null)
      // `key` is UNIQUE in the schema, so it's already a safe deterministic
      // sort on its own — `id` is added anyway for defense-in-depth
      // consistency with watchtower's migrate-to-d1.ts, where the primary
      // sort column (checked_at) is NOT unique and dropped 2 rows without it.
      .order("key", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + READ_PAGE_SIZE - 1);
    if (error) throw new Error(`Supabase read failed at offset ${from}: ${error.message}`);
    if (!data || data.length === 0) break;
    all.push(...(data as SourceMemoryRow[]));
    if (data.length < READ_PAGE_SIZE) break;
    from += READ_PAGE_SIZE;
  }
  return all;
}

// Tombstone times for soft-deleted source rows, so a retired D1 row keeps the
// deleted_at Supabase recorded rather than looking freshly forgotten.
async function readSourceTombstones(): Promise<Map<string, string>> {
  const tombstones = new Map<string, string>();
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("memories")
      .select("id, deleted_at")
      .not("deleted_at", "is", null)
      .order("id", { ascending: true })
      .range(from, from + READ_PAGE_SIZE - 1);
    if (error) throw new Error(`Supabase tombstone read failed at offset ${from}: ${error.message}`);
    if (!data || data.length === 0) break;
    for (const row of data as { id: string; deleted_at: string }[]) tombstones.set(row.id, row.deleted_at);
    if (data.length < READ_PAGE_SIZE) break;
    from += READ_PAGE_SIZE;
  }
  return tombstones;
}

async function readDestLiveRows(): Promise<DestLiveRow[]> {
  const rows = parseD1ExecuteJson(
    await d1Execute({ command: "SELECT id, key, content FROM memories WHERE deleted_at IS NULL" })
  );
  return rows.map((r) => ({ id: String(r.id), key: String(r.key), content: String(r.content) }));
}

async function embed(text: string): Promise<number[]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${WORKERS_AI_MODEL}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: [text] }),
  });
  const body = (await response.json()) as { success: boolean; result?: { data: number[][] }; errors?: unknown };
  if (!response.ok || !body.success || !body.result) {
    throw new Error(`Workers AI embed failed: ${JSON.stringify(body.errors ?? body)}`);
  }
  const vec = body.result.data[0];
  if (!vec) throw new Error("Workers AI returned no embedding");
  return vec;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function main(): Promise<void> {
  console.log("Reading memories from Supabase (claude-memory)...");
  const sourceRows = await readAllFromSupabase();
  console.log(`Read ${sourceRows.length} rows from Supabase.`);
  const sourceTombstones = await readSourceTombstones();
  const destLive = await readDestLiveRows();
  const retirements = planStaleRetirement(
    destLive,
    new Set(sourceRows.map((r) => r.id)),
    sourceTombstones,
    new Date().toISOString()
  );
  console.log(`D1 holds ${destLive.length} live rows; ${retirements.length} are not live in Supabase and will be retired.`);

  const tmpDir = await mkdtemp(join(tmpdir(), "mcp-memory-migrate-"));
  try {
    console.log("Writing memories + memories_fts to D1...");
    const batches = chunk(sourceRows, ROWS_PER_D1_STATEMENT);
    let written = 0;
    for (let i = 0; i < batches.length; i++) {
      const memFile = join(tmpDir, `memories-${i}.sql`);
      const ftsFile = join(tmpDir, `fts-${i}.sql`);
      await writeFile(memFile, buildMemoriesInsert(batches[i]), "utf8");
      await writeFile(ftsFile, buildFtsInsert(batches[i]), "utf8");
      await d1Execute({ file: memFile });
      await d1Execute({ file: ftsFile });
      written += batches[i].length;
      console.log(`  wrote ${written}/${sourceRows.length} rows...`);
    }

    if (retirements.length > 0) {
      console.log("Retiring stale D1 rows (soft delete, source tombstone time)...");
      for (const [i, batch] of chunk(retirements, ROWS_PER_D1_STATEMENT).entries()) {
        const retireFile = join(tmpDir, `retire-${i}.sql`);
        await writeFile(retireFile, buildRetireStale(batch), "utf8");
        await d1Execute({ file: retireFile });
      }
    }

    console.log("Embedding + upserting vectors (one Workers AI call per row)...");
    const vectorLines: string[] = [];
    const embeddingFailures: string[] = [];
    for (const r of sourceRows) {
      try {
        const vec = await embed(`${r.key}: ${r.content}`);
        vectorLines.push(vectorLine(r.id, vec, false));
      } catch (err) {
        console.error(`  embedding failed for "${r.key}" (${r.id}):`, err);
        embeddingFailures.push(r.id);
      }
    }
    // Retired rows get their vector flipped to deleted, as services/d1.ts
    // deleteMemory does. A failure here leaves a vector the Worker's D1 join
    // already drops, so it is logged, not fatal.
    let retiredVectors = 0;
    for (const r of retirements) {
      try {
        vectorLines.push(vectorLine(r.id, await embed(`${r.key}: ${r.content}`), true));
        retiredVectors++;
      } catch (err) {
        console.error(`  embedding failed for retired "${r.key}" (${r.id}):`, err);
      }
    }
    if (vectorLines.length > 0) {
      const ndjsonPath = join(tmpDir, "vectors.ndjson");
      await writeFile(ndjsonPath, vectorLines.join("\n") + "\n", "utf8");
      await vectorizeUpsert(ndjsonPath);
    }
    console.log(
      `  upserted ${vectorLines.length} vectors (${retiredVectors} marked deleted), ${embeddingFailures.length} embedding failures.`
    );

    const failedIds = new Set(embeddingFailures);
    const expectedVectorIds = sourceRows.map((r) => r.id).filter((id) => !failedIds.has(id));
    console.log("Waiting for Vectorize to apply the upsert...");
    const indexed = await waitFor(async () => {
      const present = await listVectorIds();
      return expectedVectorIds.every((id) => present.has(id));
    }, VECTOR_WAIT);
    if (!indexed) console.error("  Vectorize still missing ids after the wait; verification will report them.");

    console.log("Verifying (fail-closed: any mismatch aborts before cutover)...");
    const report = await verifyMigration(
      sourceRows.length,
      sourceRows
        .slice(0, Number.isFinite(SPOT_CHECK_SAMPLE_SIZE) ? SPOT_CHECK_SAMPLE_SIZE : sourceRows.length)
        .map((r) => ({
          id: r.id,
          key: r.key,
          content: r.content,
          tags: r.tags,
          type: r.type,
          content_hash: r.content_hash,
          applies_to: r.applies_to,
        })),
      embeddingFailures,
      {
        query: async (sql) => parseD1ExecuteJson(await d1Execute({ command: sql })),
        listVectorIds,
      },
    );

    console.log(`  row-count   source=${report.rowCount.sourceCount} dest=${report.rowCount.destCount} ok=${report.rowCount.ok}`);
    console.log(`  spot-check  checked=${report.spotCheck.checked} mismatches=${report.spotCheck.mismatches.length} ok=${report.spotCheck.ok}`);
    console.log(
      `  fts5        expected=${report.ftsCoverage.expectedIds} found=${report.ftsCoverage.foundIds} ok=${report.ftsCoverage.ok}`,
    );
    console.log(
      `  vectors     expected=${report.vectorCoverage.expectedIds} found=${report.vectorCoverage.vectorCount} ok=${report.vectorCoverage.ok}` +
        (embeddingFailures.length > 0 ? ` (${embeddingFailures.length} known embedding failures excluded)` : ""),
    );

    if (!report.ok) {
      console.error(JSON.stringify({
          failures: report.failures,
          mismatches: report.spotCheck.mismatches,
          missingFtsIds: report.ftsCoverage.missingIds,
          missingVectorIds: report.vectorCoverage.missingIds,
        }, null, 2));
      throw new Error(`Verification FAILED — do not cut over. ${report.failures.join("; ")}`);
    }

    console.log("Migration + verification complete.");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
