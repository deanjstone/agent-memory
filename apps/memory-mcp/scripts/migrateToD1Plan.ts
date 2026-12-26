// Pure pieces of the Supabase -> D1/Vectorize migration (argus#252, argus#704):
// the SQL it writes, which stale D1 rows it retires, and how it reads the
// Vectorize index back. The I/O lives in migrate-to-d1.ts, which runs on import
// and needs live credentials, so anything worth testing lives here instead.

import { sqlLiteral } from "./verify.js";

export interface SourceMemoryRow {
  id: string;
  key: string;
  content: string;
  tags: string[];
  type: string | null;
  created_at: string;
  updated_at: string;
  // ADR-006: the reconciler refuses any deletion whose row has no hash, so a
  // migration that drops it turns every later memory_forget into a refusal.
  content_hash: string | null;
  // argus#268: NULL means "no scope stated" and is not the same as [].
  applies_to: string[] | null;
}

// text[] in Supabase, JSON-in-TEXT in D1 — the encoding services/d1.ts reads.
function appliesToJson(appliesTo: string[] | null): string | null {
  return appliesTo === null ? null : JSON.stringify(appliesTo);
}

// deleted_at is written explicitly so a row that was tombstoned in D1 and is
// live again in the source comes back live.
export function buildMemoriesInsert(rows: SourceMemoryRow[]): string {
  const values = rows
    .map((r) =>
      [
        sqlLiteral(r.id),
        sqlLiteral(r.key),
        sqlLiteral(r.content),
        sqlLiteral(JSON.stringify(r.tags)),
        sqlLiteral(r.type),
        sqlLiteral(r.created_at),
        sqlLiteral(r.updated_at),
        "NULL",
        sqlLiteral(r.content_hash),
        sqlLiteral(appliesToJson(r.applies_to)),
      ].join(", ")
    )
    .map((tuple) => `(${tuple})`)
    .join(",\n");
  return `INSERT OR REPLACE INTO memories (id, key, content, tags, type, created_at, updated_at, deleted_at, content_hash, applies_to) VALUES\n${values};`;
}

// Tags are space-joined, matching services/d1.ts writeFts, so a row the
// migration indexed and a row the Worker indexed tokenise the same way.
export function buildFtsInsert(rows: SourceMemoryRow[]): string {
  const deletes = rows.map((r) => `DELETE FROM memories_fts WHERE id = ${sqlLiteral(r.id)};`).join("\n");
  const values = rows
    .map((r) => `(${sqlLiteral(r.id)}, ${sqlLiteral(r.key)}, ${sqlLiteral(r.content)}, ${sqlLiteral(r.tags.join(" "))})`)
    .join(",\n");
  return `${deletes}\nINSERT INTO memories_fts (id, key, content, tags) VALUES\n${values};`;
}

export interface DestLiveRow {
  id: string;
  key: string;
  content: string;
}

export interface StaleRetirement extends DestLiveRow {
  deletedAt: string;
}

/**
 * The D1 rows to soft-delete: live in D1, not live in the source.
 *
 * `deletedAt` is the source's own tombstone time when it has one. Stamping the
 * run's time instead would make every retired row read to the store→files
 * reconciler as a forget that just happened. A row gone from the source
 * entirely (hard-deleted, no tombstone) gets `runAt`.
 */
export function planStaleRetirement(
  destLive: readonly DestLiveRow[],
  sourceLiveIds: ReadonlySet<string>,
  sourceDeletedAt: ReadonlyMap<string, string>,
  runAt: string
): StaleRetirement[] {
  return destLive
    .filter((row) => !sourceLiveIds.has(row.id))
    .map((row) => ({ ...row, deletedAt: sourceDeletedAt.get(row.id) ?? runAt }));
}

export function buildRetireStale(retirements: readonly StaleRetirement[]): string {
  return retirements
    .map(
      (r) =>
        `UPDATE memories SET deleted_at = ${sqlLiteral(r.deletedAt)} WHERE id = ${sqlLiteral(r.id)} AND deleted_at IS NULL;`
    )
    .join("\n");
}

/** One NDJSON line for `wrangler vectorize upsert --file`. */
export function vectorLine(id: string, values: number[], deleted: boolean): string {
  return JSON.stringify({ id, values, metadata: { deleted } });
}

export interface VectorListPage {
  ids: string[];
  nextCursor: string | null;
}

/**
 * Parses one page of `wrangler vectorize list-vectors --json`:
 * `{ count, totalCount, isTruncated, nextCursor?, vectors: [{ id }] }`.
 * Strict for the same reason parseD1ExecuteJson is: a misread envelope must not
 * become "zero vectors".
 */
export function parseVectorListPage(stdout: string): VectorListPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`vectorize list-vectors returned non-JSON output: ${(err as Error).message}`);
  }
  const page = parsed as { vectors?: unknown; isTruncated?: unknown; nextCursor?: unknown };
  if (Array.isArray(parsed) || !Array.isArray(page.vectors)) {
    throw new Error("vectorize list-vectors result had no `vectors` array");
  }
  const ids = (page.vectors as { id: unknown }[]).map((v) => String(v.id));
  if (page.isTruncated === true) {
    if (typeof page.nextCursor !== "string" || page.nextCursor === "") {
      throw new Error("vectorize list-vectors was truncated but returned no cursor");
    }
    return { ids, nextCursor: page.nextCursor };
  }
  return { ids, nextCursor: null };
}

export async function listAllVectorIds(
  fetchPage: (cursor: string | null) => Promise<VectorListPage>
): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await fetchPage(cursor);
    for (const id of page.ids) ids.add(id);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return ids;
}

/**
 * Polls `check` until it passes or the attempts run out. Vectorize applies
 * upserts asynchronously, so a list taken straight after an upsert can lag it;
 * the caller waits here and the fail-closed verifier still has the last word.
 */
export async function waitFor(
  check: () => Promise<boolean>,
  { attempts, delayMs }: { attempts: number; delayMs: number }
): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await check()) return true;
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

/**
 * The environment wrangler runs under. The migration's own CLOUDFLARE_API_TOKEN
 * is a Workers-AI-only token for the embedding calls; wrangler prefers that
 * variable over its OAuth session, so left in place it makes every D1 and
 * Vectorize call fail with 7403. Wrangler gets the session instead.
 */
export function wranglerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CLOUDFLARE_API_TOKEN: _workersAiToken, ...rest } = env;
  return rest;
}
