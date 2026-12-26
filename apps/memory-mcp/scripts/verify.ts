// Pure verification logic for the Supabase -> D1/Vectorize data migration
// (argus#252). Kept free of any network/DB code so it's unit-testable
// against fixtures. Mirrors apps/watchtower/scripts/verify.ts's shape.

export interface RowCountResult {
  ok: boolean;
  sourceCount: number;
  destCount: number;
}

export function verifyRowCounts(sourceCount: number, destCount: number): RowCountResult {
  return { ok: sourceCount === destCount, sourceCount, destCount };
}

export interface MemoryRow {
  id: string;
  key: string;
  content: string;
  tags: string[];
  type: string | null;
  content_hash: string | null;
  applies_to: string[] | null;
}

export interface SpotCheckMismatch {
  id: string;
  field: keyof MemoryRow;
  sourceValue: unknown;
  destValue: unknown;
}

export interface SpotCheckResult {
  ok: boolean;
  checked: number;
  mismatches: SpotCheckMismatch[];
}

const COMPARED_FIELDS: (keyof MemoryRow)[] = ["key", "content", "type", "content_hash"];

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

// Compares a sample of rows keyed by id. `tags` is compared as a
// order-independent set since D1's JSON-array encoding doesn't guarantee the
// same ordering Supabase's text[] produced. `applies_to` is compared the same
// way, except that NULL ("no scope stated") never equals a list, empty or not.
export function spotCheck(sourceSample: MemoryRow[], destById: Map<string, MemoryRow>): SpotCheckResult {
  const mismatches: SpotCheckMismatch[] = [];

  for (const sourceRow of sourceSample) {
    const destRow = destById.get(sourceRow.id);
    if (!destRow) {
      mismatches.push({ id: sourceRow.id, field: "id", sourceValue: sourceRow.id, destValue: undefined });
      continue;
    }
    for (const field of COMPARED_FIELDS) {
      if (sourceRow[field] !== destRow[field]) {
        mismatches.push({ id: sourceRow.id, field, sourceValue: sourceRow[field], destValue: destRow[field] });
      }
    }
    if (!sameSet(sourceRow.tags, destRow.tags)) {
      mismatches.push({ id: sourceRow.id, field: "tags", sourceValue: sourceRow.tags, destValue: destRow.tags });
    }
    const sourceScope = sourceRow.applies_to;
    const destScope = destRow.applies_to;
    const scopeMatches =
      sourceScope === null || destScope === null ? sourceScope === destScope : sameSet(sourceScope, destScope);
    if (!scopeMatches) {
      mismatches.push({ id: sourceRow.id, field: "applies_to", sourceValue: sourceScope, destValue: destScope });
    }
  }

  return { ok: mismatches.length === 0, checked: sourceSample.length, mismatches };
}

export interface VectorCoverageResult {
  ok: boolean;
  expectedIds: number;
  vectorCount: number;
  missingIds: string[];
}

// Every non-deleted memory that was successfully embedded should have a
// matching Vectorize vector. Doesn't fail on partial embedding coverage by
// itself (a memory can legitimately have no vector if embedding failed and
// was logged, matching today's "store without vector" fallback) — the
// caller decides whether missingIds is acceptable by comparing it against
// the migration run's own logged embedding failures.
export function checkVectorCoverage(expectedIds: string[], vectorIds: Set<string>): VectorCoverageResult {
  const missingIds = expectedIds.filter((id) => !vectorIds.has(id));
  return { ok: missingIds.length === 0, expectedIds: expectedIds.length, vectorCount: vectorIds.size, missingIds };
}

export interface FtsCoverageResult {
  ok: boolean;
  expectedIds: number;
  foundIds: number;
  missingIds: string[];
}

// #249 chose an application-synced (non-external-content) FTS5 table over
// trigger-based sync, so nothing in D1 itself guarantees memories_fts stayed in
// step with memories — a migration that wrote every row and no index entry would
// leave `memory_search`'s lexical path silently empty. Row-count parity on
// `memories` alone cannot see that, so it gets its own check.
export function checkFtsCoverage(expectedIds: string[], ftsIds: Set<string>): FtsCoverageResult {
  const missingIds = expectedIds.filter((id) => !ftsIds.has(id));
  return { ok: missingIds.length === 0, expectedIds: expectedIds.length, foundIds: ftsIds.size, missingIds };
}

// ---------------------------------------------------------------------------
// Verification pipeline
//
// The comparators above are pure, but the plumbing that feeds them — parsing
// `wrangler d1 execute --json` output, building the `IN (...)` clause, decoding
// D1's TEXT-encoded `tags` back into an array — is exactly where a corrupted
// migration would be masked by a verifier that "passed" because it never saw
// the rows. So that plumbing lives here too, behind an injected query runner,
// and is exercised in test/workers/migrationVerification.test.ts against real
// (simulated) D1 with deliberately injected mismatches.
// ---------------------------------------------------------------------------

/** Escapes a value for inline SQL. Only used to build read-side `IN (...)` clauses. */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Unwraps `wrangler d1 execute --remote --json`'s envelope:
 * `[{ results: [...], success: true, meta: {...} }]`.
 *
 * Strict on purpose — an unparseable or unexpected envelope throws rather than
 * degrading to "zero rows", which would otherwise read as a clean spot-check
 * over an empty sample.
 */
export function parseD1ExecuteJson(stdout: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`d1 execute returned non-JSON output: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("d1 execute returned no statement results");
  }
  const results = (parsed[0] as { results?: unknown }).results;
  if (!Array.isArray(results)) {
    throw new Error("d1 execute result had no `results` array");
  }
  return results as Record<string, unknown>[];
}

/** Runs one read-only SQL statement and returns its rows. */
export type D1QueryRunner = (sql: string) => Promise<Record<string, unknown>[]>;

export interface VerifyMigrationDeps {
  query: D1QueryRunner;
  /** Every vector id currently present in the destination Vectorize index. */
  listVectorIds: () => Promise<Set<string>>;
}

export interface MigrationVerificationReport {
  ok: boolean;
  rowCount: RowCountResult;
  spotCheck: SpotCheckResult;
  ftsCoverage: FtsCoverageResult;
  vectorCoverage: VectorCoverageResult;
  /** Human-readable reason(s) the run failed. Empty iff `ok`. */
  failures: string[];
}

// D1 stores `tags` as a TEXT column holding a JSON array. Anything that doesn't
// decode to an array is a corrupted destination row, not an empty tag list —
// returning [] here would let it compare equal to a genuinely empty source.
function decodeTags(raw: unknown): string[] | null {
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

// `applies_to` is nullable, so SQL NULL decodes to null ("no scope stated").
// Anything else that isn't a JSON array is corrupted, as with tags.
const CORRUPT = Symbol("corrupt");
function decodeAppliesTo(raw: unknown): string[] | null | typeof CORRUPT {
  if (raw === null || raw === undefined) return null;
  return decodeTags(raw) ?? CORRUPT;
}

/**
 * Fail-closed verification of a completed Supabase -> D1/Vectorize migration.
 *
 * `sourceSample` is the set of source rows to spot-check (the caller decides
 * how to sample; migrate-to-d1.ts checks all of them, the table being small).
 * `sourceCount` is the *total* source row count, which is what row-count parity
 * is measured against — passing a sample as the count would make parity
 * trivially satisfiable.
 *
 * `embeddingFailureIds` are rows the migration already logged as un-embeddable;
 * they're excluded from the expected vector set rather than silently tolerated,
 * so an unexplained missing vector still fails.
 */
export async function verifyMigration(
  sourceCount: number,
  sourceSample: MemoryRow[],
  embeddingFailureIds: readonly string[],
  deps: VerifyMigrationDeps
): Promise<MigrationVerificationReport> {
  const failures: string[] = [];

  const countRows = await deps.query("SELECT COUNT(*) as count FROM memories WHERE deleted_at IS NULL");
  const destCount = Number(countRows[0]?.count ?? Number.NaN);
  const rowCount = verifyRowCounts(sourceCount, destCount);
  if (!rowCount.ok) {
    failures.push(`row-count parity: source=${rowCount.sourceCount} dest=${rowCount.destCount}`);
  }

  // An empty sample would make spotCheck vacuously ok; that is a verifier
  // failure, not a pass.
  if (sourceSample.length === 0) {
    failures.push("spot-check sample was empty");
  }

  const idsClause = sourceSample.map((r) => sqlLiteral(r.id)).join(",");
  const destRaw = idsClause
    ? await deps.query(
        `SELECT id, key, content, tags, type, content_hash, applies_to FROM memories WHERE id IN (${idsClause})`
      )
    : [];

  const destById = new Map<string, MemoryRow>();
  for (const raw of destRaw) {
    const id = String(raw.id);
    const tags = decodeTags(raw.tags);
    if (tags === null) {
      failures.push(`row ${id}: destination tags are not a JSON array (${JSON.stringify(raw.tags)})`);
      continue; // leave it absent so spotCheck also reports it as missing
    }
    const appliesTo = decodeAppliesTo(raw.applies_to);
    if (appliesTo === CORRUPT) {
      failures.push(`row ${id}: destination applies_to is not a JSON array (${JSON.stringify(raw.applies_to)})`);
      continue;
    }
    destById.set(id, {
      id,
      key: raw.key as string,
      content: raw.content as string,
      tags,
      type: (raw.type ?? null) as string | null,
      content_hash: (raw.content_hash ?? null) as string | null,
      applies_to: appliesTo,
    });
  }

  const spot = spotCheck(sourceSample, destById);
  if (!spot.ok) {
    failures.push(`spot-check: ${spot.mismatches.length} mismatch(es) across ${spot.checked} row(s)`);
  }

  const ftsRaw = idsClause ? await deps.query(`SELECT id FROM memories_fts WHERE id IN (${idsClause})`) : [];
  const ftsCoverage = checkFtsCoverage(
    sourceSample.map((r) => r.id),
    new Set(ftsRaw.map((r) => String(r.id)))
  );
  if (!ftsCoverage.ok) {
    failures.push(`FTS5 coverage: ${ftsCoverage.missingIds.length} id(s) missing from memories_fts`);
  }

  const failed = new Set(embeddingFailureIds);
  const expectedVectorIds = sourceSample.filter((r) => !failed.has(r.id)).map((r) => r.id);
  const vectorCoverage = checkVectorCoverage(expectedVectorIds, await deps.listVectorIds());
  if (!vectorCoverage.ok) {
    failures.push(`vector coverage: ${vectorCoverage.missingIds.length} id(s) have no vector`);
  }

  return { ok: failures.length === 0, rowCount, spotCheck: spot, ftsCoverage, vectorCoverage, failures };
}
