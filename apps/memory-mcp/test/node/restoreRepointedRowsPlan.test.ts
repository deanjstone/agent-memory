// argus#1128 / memory-mcp#185: the repoint writes a journal of each row's body before
// it touches the row, and an after-log of the updated_at each write left. A restore
// rewrites a row to its journalled body only where it still carries the updated_at
// the repoint left, so a row edited since is reported, never overwritten.
import { describe, expect, it } from "vitest";
import { planRestore, type JournalRow } from "../../scripts/restoreRepointedRowsPlan.js";

const journal: JournalRow[] = [
  { key: "fact_a", id: "id-a", content: "see [[x]]", contentHash: null, updatedAt: "2026-12-01T00:00:00Z" },
  { key: "fact_b", id: "id-b", content: "see [[y]]", contentHash: "hash-b", updatedAt: "2026-12-02T00:00:00Z" },
  { key: "fact_c", id: "id-c", content: "see [[z]]", contentHash: "hash-c", updatedAt: "2026-12-03T00:00:00Z" },
];

describe("planRestore", () => {
  it("restores each journalled row at the updated_at its repoint write left", () => {
    expect(
      planRestore(journal, [
        { key: "fact_a", updatedAtAfter: "2026-12-19T08:00:00Z" },
        { key: "fact_b", updatedAtAfter: "2026-12-19T08:00:01Z" },
      ])
    ).toEqual([
      { key: "fact_a", expectedUpdatedAt: "2026-12-19T08:00:00Z", content: "see [[x]]" },
      { key: "fact_b", expectedUpdatedAt: "2026-12-19T08:00:01Z", content: "see [[y]]" },
    ]);
  });

  it("plans nothing for a journalled row the repoint never wrote", () => {
    expect(planRestore(journal, [])).toEqual([]);
  });

  it("ignores an after-log entry with no journal row", () => {
    expect(planRestore(journal, [{ key: "fact_zz", updatedAtAfter: "2026-12-19T08:00:00Z" }])).toEqual([]);
  });

  it("uses the last after-log entry when a key was written more than once", () => {
    expect(
      planRestore(journal, [
        { key: "fact_c", updatedAtAfter: "2026-12-19T08:00:00Z" },
        { key: "fact_c", updatedAtAfter: "2026-12-19T08:05:00Z" },
      ])
    ).toEqual([{ key: "fact_c", expectedUpdatedAt: "2026-12-19T08:05:00Z", content: "see [[z]]" }]);
  });
});
