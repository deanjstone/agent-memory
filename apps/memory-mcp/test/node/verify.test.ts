import { describe, it, expect } from "vitest";
import { verifyRowCounts, spotCheck, checkVectorCoverage, type MemoryRow } from "../../scripts/verify.js";

describe("verifyRowCounts", () => {
  it("passes when counts match", () => {
    expect(verifyRowCounts(749, 749)).toEqual({ ok: true, sourceCount: 749, destCount: 749 });
  });

  it("fails closed when destination is short", () => {
    const result = verifyRowCounts(749, 748);
    expect(result.ok).toBe(false);
  });
});

function row(overrides: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id: "id-1",
    key: "decision/example/status",
    content: "some content",
    tags: ["decision", "example"],
    type: "decision",
    content_hash: "h1",
    applies_to: ["argus"],
    ...overrides,
  };
}

describe("spotCheck", () => {
  it("passes when every sampled row matches, tags in any order", () => {
    const source = [row({ id: "a", tags: ["decision", "example"] })];
    const destById = new Map([["a", row({ id: "a", tags: ["example", "decision"] })]]);
    expect(spotCheck(source, destById)).toEqual({ ok: true, checked: 1, mismatches: [] });
  });

  it("fails closed when a sampled row is missing from the destination", () => {
    const result = spotCheck([row({ id: "a" })], new Map());
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([{ id: "a", field: "id", sourceValue: "a", destValue: undefined }]);
  });

  it("fails closed on a content mismatch", () => {
    const source = [row({ id: "a", content: "original" })];
    const destById = new Map([["a", row({ id: "a", content: "corrupted" })]]);
    const result = spotCheck(source, destById);
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([{ id: "a", field: "content", sourceValue: "original", destValue: "corrupted" }]);
  });

  it("fails closed on a real tag difference (not just ordering)", () => {
    const source = [row({ id: "a", tags: ["decision", "example"] })];
    const destById = new Map([["a", row({ id: "a", tags: ["decision", "other"] })]]);
    const result = spotCheck(source, destById);
    expect(result.ok).toBe(false);
    expect(result.mismatches[0].field).toBe("tags");
  });
});

describe("spotCheck — content_hash and applies_to", () => {
  it("fails closed on a dropped content_hash", () => {
    const result = spotCheck([row({ id: "a" })], new Map([["a", row({ id: "a", content_hash: null })]]));
    expect(result.mismatches).toEqual([{ id: "a", field: "content_hash", sourceValue: "h1", destValue: null }]);
  });

  it("treats NULL applies_to and an empty list as different answers", () => {
    const result = spotCheck(
      [row({ id: "a", applies_to: null })],
      new Map([["a", row({ id: "a", applies_to: [] })]])
    );
    expect(result.mismatches).toEqual([{ id: "a", field: "applies_to", sourceValue: null, destValue: [] }]);
  });

  it("compares applies_to order-independently", () => {
    const result = spotCheck(
      [row({ id: "a", applies_to: ["argus", "wsl2"] })],
      new Map([["a", row({ id: "a", applies_to: ["wsl2", "argus"] })]])
    );
    expect(result.ok).toBe(true);
  });
});

describe("checkVectorCoverage", () => {
  it("passes when every expected id has a vector", () => {
    const result = checkVectorCoverage(["a", "b"], new Set(["a", "b", "c"]));
    expect(result).toEqual({ ok: true, expectedIds: 2, vectorCount: 3, missingIds: [] });
  });

  it("fails closed and reports which ids are missing a vector", () => {
    const result = checkVectorCoverage(["a", "b"], new Set(["a"]));
    expect(result.ok).toBe(false);
    expect(result.missingIds).toEqual(["b"]);
  });
});
