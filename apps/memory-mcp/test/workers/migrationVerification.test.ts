// The negative test for the Supabase -> D1/Vectorize migration's verifier
// (argus#252's Testing Decisions: "tested against a small fixture dataset with
// deliberately injected mismatches, confirming row-count and spot-check
// verification actually fails closed rather than only being exercised on
// already-correct data").
//
// Every case below migrates the same fixture into real (simulated) D1, then
// corrupts the destination in exactly one way and asserts the verifier reports
// it. A verifier only ever run against a correct destination proves nothing —
// so the assertions here are mostly about failure, and the one clean-run case
// exists to show the corruptions are what's being detected rather than a
// verifier that fails on everything.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseD1ExecuteJson,
  verifyMigration,
  type MemoryRow,
  type VerifyMigrationDeps,
} from "../../scripts/verify.js";
import {
  buildFtsInsert,
  buildMemoriesInsert,
  buildRetireStale,
  planStaleRetirement,
  type SourceMemoryRow,
} from "../../scripts/migrateToD1Plan.js";

// Deliberately awkward content: an apostrophe (SQL escaping), a newline, and
// non-ASCII — the three things that most plausibly survive a migration in
// mangled form and would still pass a length-only or count-only check.
const FIXTURE: MemoryRow[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    key: "example-theme-one/git",
    content: "Don't commit to main — branch first.",
    tags: ["fact", "critical"],
    type: "fact",
    content_hash: "hash-git",
    applies_to: ["all-repos"],
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    key: "pattern/node-noninteractive-path",
    content: "systemd units don't source .zshrc.\nUse the stable alias path.",
    tags: ["pattern"],
    type: "pattern",
    content_hash: "hash-fnm",
    applies_to: ["wsl2", "homelab"],
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    key: "decision/argus/status",
    content: "Cutover is build-and-verify only — nothing is flipped.",
    tags: ["decision", "argus"],
    type: "decision",
    content_hash: null,
    applies_to: ["argus"],
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    key: "reference/unicode",
    content: "naïve café — em—dash, ünïcödé, 日本語",
    tags: ["reference"],
    type: "reference",
    content_hash: "hash-unicode",
    applies_to: null,
  },
  {
    id: "55555555-5555-4555-8555-555555555555",
    key: "reference/no-tags",
    content: "A row with no tags at all.",
    tags: [],
    type: null,
    content_hash: null,
    applies_to: null,
  },
];

function asSource(r: MemoryRow): SourceMemoryRow {
  return { ...r, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
}

/** Writes the fixture into D1 with migrate-to-d1.ts's own SQL builders: memories + memories_fts. */
async function migrateFixture(rows: MemoryRow[] = FIXTURE): Promise<void> {
  if (rows.length === 0) return;
  await runSql(buildMemoriesInsert(rows.map(asSource)));
  await runSql(buildFtsInsert(rows.map(asSource)));
}

// Runs a builder's output statement by statement. exec() would split on every
// newline, including the one inside a quoted content literal, so each
// statement goes through prepare() instead. Statements end ";\n" or at EOF.
async function runSql(sql: string): Promise<void> {
  for (const statement of sql.split(/;\n/)) {
    const trimmed = statement.trim().replace(/;$/, "");
    if (trimmed) await env.DB.prepare(trimmed).run();
  }
}

/** Injected deps: real D1 for the query side, a controllable set for Vectorize. */
function deps(vectorIds: string[] = FIXTURE.map((r) => r.id)): VerifyMigrationDeps {
  return {
    query: async (sql) => {
      const { results } = await env.DB.prepare(sql).all();
      return results as Record<string, unknown>[];
    },
    listVectorIds: async () => new Set(vectorIds),
  };
}

describe("verifyMigration — fixture dataset", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM memories");
    await env.DB.exec("DELETE FROM memories_fts");
  });

  it("passes on a clean migration", async () => {
    await migrateFixture();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.rowCount).toEqual({ ok: true, sourceCount: 5, destCount: 5 });
    expect(report.spotCheck.checked).toBe(5);
    expect(report.spotCheck.mismatches).toEqual([]);
    expect(report.ftsCoverage.ok).toBe(true);
    expect(report.vectorCoverage.ok).toBe(true);
  });

  it("MISMATCH: a dropped row fails row-count parity and is named by the spot check", async () => {
    await migrateFixture(FIXTURE.filter((r) => r.id !== FIXTURE[2]!.id));

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.rowCount).toEqual({ ok: false, sourceCount: 5, destCount: 4 });
    expect(report.spotCheck.mismatches).toContainEqual({
      id: FIXTURE[2]!.id,
      field: "id",
      sourceValue: FIXTURE[2]!.id,
      destValue: undefined,
    });
    expect(report.failures).toEqual([
      "row-count parity: source=5 dest=4",
      "spot-check: 1 mismatch(es) across 5 row(s)",
      "FTS5 coverage: 1 id(s) missing from memories_fts",
    ]);
  });

  it("MISMATCH: corrupted content fails the spot check while row counts still agree", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET content = ? WHERE id = ?")
      .bind("Dont commit to main - branch first.", FIXTURE[0]!.id)
      .run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.rowCount.ok).toBe(true); // the trap a count-only verifier falls into
    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      {
        id: FIXTURE[0]!.id,
        field: "content",
        sourceValue: "Don't commit to main — branch first.",
        destValue: "Dont commit to main - branch first.",
      },
    ]);
  });

  it("MISMATCH: a truncated multi-line value is caught, not treated as equal", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET content = ? WHERE id = ?")
      .bind("systemd units don't source .zshrc.", FIXTURE[1]!.id)
      .run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches.map((m) => m.field)).toEqual(["content"]);
  });

  it("MISMATCH: a changed tag fails, but a reordered tag list does not", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET tags = ? WHERE id = ?")
      .bind(JSON.stringify(["critical", "fact"]), FIXTURE[0]!.id)
      .run();
    await env.DB.prepare("UPDATE memories SET tags = ? WHERE id = ?")
      .bind(JSON.stringify(["decision", "wrong-project"]), FIXTURE[2]!.id)
      .run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      {
        id: FIXTURE[2]!.id,
        field: "tags",
        sourceValue: ["decision", "argus"],
        destValue: ["decision", "wrong-project"],
      },
    ]);
  });

  it("MISMATCH: a dropped `type` fails, even though every other column matches", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET type = NULL WHERE id = ?").bind(FIXTURE[3]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      { id: FIXTURE[3]!.id, field: "type", sourceValue: "reference", destValue: null },
    ]);
  });

  it("MISMATCH: tags stored as something other than a JSON array fails closed, not as an empty list", async () => {
    await migrateFixture();
    // The shape a naive `tags` port produces — Postgres text[] literal syntax
    // written straight through instead of re-encoded as JSON.
    await env.DB.prepare("UPDATE memories SET tags = ? WHERE id = ?").bind("{reference}", FIXTURE[4]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.failures[0]).toContain("destination tags are not a JSON array");
    // The source row's tags are [] — an implementation that decoded the bad
    // value to [] would have compared equal and passed.
    expect(FIXTURE[4]!.tags).toEqual([]);
  });

  it("MISMATCH: rows written to `memories` but never indexed into memories_fts", async () => {
    await migrateFixture();
    await env.DB.prepare("DELETE FROM memories_fts WHERE id = ?").bind(FIXTURE[1]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.rowCount.ok).toBe(true);
    expect(report.spotCheck.ok).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.ftsCoverage.missingIds).toEqual([FIXTURE[1]!.id]);
  });

  it("MISMATCH: a missing vector fails coverage", async () => {
    await migrateFixture();

    const report = await verifyMigration(
      FIXTURE.length,
      FIXTURE,
      [],
      deps(FIXTURE.filter((r) => r.id !== FIXTURE[3]!.id).map((r) => r.id))
    );

    expect(report.ok).toBe(false);
    expect(report.vectorCoverage.missingIds).toEqual([FIXTURE[3]!.id]);
    expect(report.failures).toEqual(["vector coverage: 1 id(s) have no vector"]);
  });

  it("a vector missing for a row whose embedding was already logged as failed is not a new failure", async () => {
    await migrateFixture();

    const report = await verifyMigration(
      FIXTURE.length,
      FIXTURE,
      [FIXTURE[3]!.id],
      deps(FIXTURE.filter((r) => r.id !== FIXTURE[3]!.id).map((r) => r.id))
    );

    expect(report.ok).toBe(true);
    expect(report.vectorCoverage.expectedIds).toBe(4);
  });

  it("MISMATCH: an empty spot-check sample is a verifier failure, not a vacuous pass", async () => {
    const report = await verifyMigration(0, [], [], deps([]));

    expect(report.ok).toBe(false);
    expect(report.rowCount.ok).toBe(true); // 0 === 0
    expect(report.failures).toEqual(["spot-check sample was empty"]);
  });

  it("MISMATCH: soft-deleted destination rows do not count towards parity", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE id = ?")
      .bind("2026-01-02T00:00:00Z", FIXTURE[0]!.id)
      .run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.rowCount).toEqual({ ok: false, sourceCount: 5, destCount: 4 });
    expect(report.ok).toBe(false);
  });
});

describe("verifyMigration — content_hash and applies_to (argus#704)", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM memories");
    await env.DB.exec("DELETE FROM memories_fts");
  });

  it("the migration's own insert carries both columns through", async () => {
    await migrateFixture();

    const row = await env.DB.prepare("SELECT content_hash, applies_to FROM memories WHERE id = ?")
      .bind(FIXTURE[1]!.id)
      .first<{ content_hash: string | null; applies_to: string | null }>();
    expect(row).toEqual({ content_hash: "hash-fnm", applies_to: JSON.stringify(["wsl2", "homelab"]) });

    const unscoped = await env.DB.prepare("SELECT content_hash, applies_to FROM memories WHERE id = ?")
      .bind(FIXTURE[4]!.id)
      .first<{ content_hash: string | null; applies_to: string | null }>();
    expect(unscoped).toEqual({ content_hash: null, applies_to: null });
  });

  it("MISMATCH: a dropped content_hash fails, even though content matches", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET content_hash = NULL WHERE id = ?").bind(FIXTURE[0]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      { id: FIXTURE[0]!.id, field: "content_hash", sourceValue: "hash-git", destValue: null },
    ]);
  });

  it("MISMATCH: a dropped applies_to fails", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET applies_to = NULL WHERE id = ?").bind(FIXTURE[2]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      { id: FIXTURE[2]!.id, field: "applies_to", sourceValue: ["argus"], destValue: null },
    ]);
  });

  it("MISMATCH: an empty list where the source stated no scope is not the same answer", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET applies_to = '[]' WHERE id = ?").bind(FIXTURE[3]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.spotCheck.mismatches).toEqual([
      { id: FIXTURE[3]!.id, field: "applies_to", sourceValue: null, destValue: [] },
    ]);
  });

  it("a reordered applies_to list is not a mismatch", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET applies_to = ? WHERE id = ?")
      .bind(JSON.stringify(["homelab", "wsl2"]), FIXTURE[1]!.id)
      .run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.failures).toEqual([]);
  });

  it("MISMATCH: applies_to stored as something other than a JSON array fails closed", async () => {
    await migrateFixture();
    await env.DB.prepare("UPDATE memories SET applies_to = ? WHERE id = ?").bind("{argus}", FIXTURE[2]!.id).run();

    const report = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());

    expect(report.ok).toBe(false);
    expect(report.failures[0]).toContain("destination applies_to is not a JSON array");
  });
});

describe("stale-row retirement (argus#704)", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM memories");
    await env.DB.exec("DELETE FROM memories_fts");
  });

  const STALE: MemoryRow = {
    id: "99999999-9999-4999-8999-999999999999",
    key: "fact_forgotten_in_source",
    content: "Forgotten in Supabase after D1's snapshot was taken.",
    tags: ["fact"],
    type: "fact",
    content_hash: null,
    applies_to: null,
  };

  it("a D1 row no longer live in the source breaks parity until it is retired", async () => {
    await migrateFixture([STALE]);
    await migrateFixture();

    const before = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());
    expect(before.rowCount).toEqual({ ok: false, sourceCount: 5, destCount: 6 });

    const { results } = await env.DB.prepare("SELECT id, key, content FROM memories WHERE deleted_at IS NULL").all<{
      id: string;
      key: string;
      content: string;
    }>();
    const plan = planStaleRetirement(
      results,
      new Set(FIXTURE.map((r) => r.id)),
      new Map([[STALE.id, "2026-03-01T00:00:00Z"]]),
      "2026-10-20T00:00:00Z"
    );
    expect(plan.map((p) => p.id)).toEqual([STALE.id]);
    await runSql(buildRetireStale(plan));

    const after = await verifyMigration(FIXTURE.length, FIXTURE, [], deps());
    expect(after.failures).toEqual([]);

    const tombstone = await env.DB.prepare("SELECT deleted_at FROM memories WHERE id = ?")
      .bind(STALE.id)
      .first<{ deleted_at: string }>();
    // The source's own tombstone time, not the run's: a fresh deleted_at would
    // read to the reconciler as a forget that just happened.
    expect(tombstone?.deleted_at).toBe("2026-03-01T00:00:00Z");
  });
});

describe("parseD1ExecuteJson", () => {
  it("unwraps wrangler's statement-results envelope", () => {
    const stdout = JSON.stringify([{ results: [{ count: 749 }], success: true, meta: {} }]);
    expect(parseD1ExecuteJson(stdout)).toEqual([{ count: 749 }]);
  });

  it("throws rather than reporting zero rows when wrangler printed something else", () => {
    expect(() => parseD1ExecuteJson("✘ [ERROR] no such table: memories")).toThrow(/non-JSON output/);
    expect(() => parseD1ExecuteJson("[]")).toThrow(/no statement results/);
    expect(() => parseD1ExecuteJson(JSON.stringify([{ success: false }]))).toThrow(/no `results` array/);
  });
});
