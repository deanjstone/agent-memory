// context#213: the store half of the one-time v2 type migration. The vault is
// migrated by CONTEXT's scripts/migrate_memory_types_v2.py; this plans the
// matching re-key/re-type of the store's rows so key, page name and filename
// stay one identity (the sync keys rows by frontmatter `name`).
import { describe, expect, it } from "vitest";
import { planStoreMigration, type MapEntry, type StoreRow } from "../../scripts/migrateTypesV2Plan.js";

const map: MapEntry[] = [
  { oldStem: "feedback_gotcha", oldName: "feedback_gotcha", newStem: "fact_gotcha", newType: "fact" },
  { oldStem: "feedback_old_slug", oldName: "legacy-hyphen-name", newStem: "methodology_old_slug", newType: "methodology" },
  { oldStem: "reference_sample_mcp_tool", oldName: "reference_sample_mcp_tool", newStem: "reference_sample_mcp_tool", newType: "reference" },
  { oldStem: "project_state", oldName: "project_state", newStem: "fact_state", newType: "fact" },
];

function row(id: string, key: string, type: string | null, tags: string[] = type ? [type] : [], deleted = false): StoreRow {
  return { id, key, type, tags, deleted };
}

describe("planStoreMigration", () => {
  it("re-keys and re-types a row whose key is the page's old stem", () => {
    const plan = planStoreMigration([row("1", "feedback_gotcha", "feedback")], map);
    expect(plan.updates).toEqual([{ id: "1", fromKey: "feedback_gotcha", toKey: "fact_gotcha", type: "fact", tags: ["fact"] }]);
  });

  it("matches by old frontmatter name, hyphenated", () => {
    const plan = planStoreMigration([row("1", "legacy-hyphen-name", "feedback")], map);
    expect(plan.updates[0]).toMatchObject({ toKey: "methodology_old_slug", type: "methodology" });
  });

  it("matches a key whose hyphens differ from the page's underscores", () => {
    const plan = planStoreMigration([row("1", "feedback-gotcha", "feedback")], map);
    expect(plan.updates[0]).toMatchObject({ toKey: "fact_gotcha" });
  });

  it("matches a key missing the page's type prefix", () => {
    const plan = planStoreMigration([row("1", "sample-mcp-tool", "reference")], map);
    expect(plan.updates[0]).toMatchObject({ toKey: "reference_sample_mcp_tool", type: "reference" });
  });

  it("matches a key equal to the page's old name minus its type prefix", () => {
    const withName: MapEntry[] = [{ oldStem: "feedback_hf_ts", oldName: "feedback_hf_ts_any", newStem: "fact_hf_ts", newType: "fact" }];
    const plan = planStoreMigration([row("1", "hf-ts-any", "feedback")], withName);
    expect(plan.updates[0]).toMatchObject({ toKey: "fact_hf_ts", type: "fact" });
  });

  it("types an untyped row that carries a legacy type tag (sync-created rows)", () => {
    const plan = planStoreMigration([row("1", "project_state", null, ["project", "critical"])], map);
    expect(plan.updates[0]).toMatchObject({ toKey: "fact_state", type: "fact", tags: ["fact", "critical"] });
  });

  it("leaves a row with no legacy type and no legacy tag alone", () => {
    const plan = planStoreMigration([row("1", "session/abc", null, ["session"])], map);
    expect(plan.updates).toEqual([]);
    expect(plan.untouched).toBe(1);
  });

  it("re-types an unmatched legacy row by the default mapping, key unchanged, and reports it", () => {
    const plan = planStoreMigration([row("1", "orphan-row", "feedback"), row("2", "who", "user"), row("3", "p", "project")], map);
    expect(plan.updates.map((u) => [u.toKey, u.type])).toEqual([["orphan-row", "pattern"], ["who", "fact"], ["p", "decision"]]);
    expect(plan.unmatched).toEqual(["orphan-row", "who", "p"]);
  });

  it("re-types a tombstone too, so dropping the legacy enum values cannot fail on it", () => {
    const plan = planStoreMigration([row("1", "feedback_gotcha", "feedback", ["feedback"], true)], map);
    expect(plan.updates[0]).toMatchObject({ type: "fact" });
  });

  it("when two rows want one key, the live row takes it and the tombstone keeps its key", () => {
    const plan = planStoreMigration(
      [row("1", "feedback-gotcha", "feedback", ["feedback"], true), row("2", "feedback_gotcha", "feedback")],
      map
    );
    const byId = Object.fromEntries(plan.updates.map((u) => [u.id, u]));
    expect(byId["2"].toKey).toBe("fact_gotcha");
    expect(byId["1"].toKey).toBe("feedback-gotcha");
    expect(byId["1"].type).toBe("fact");
  });

  it("when two live rows want one key, the exact-key row takes it and its hyphenated twin is soft-deleted", () => {
    const plan = planStoreMigration([row("1", "feedback-gotcha", "feedback"), row("2", "feedback_gotcha", "feedback")], map);
    const byId = Object.fromEntries(plan.updates.map((u) => [u.id, u]));
    expect(byId["2"].toKey).toBe("fact_gotcha");
    expect(byId["1"].toKey).toBe("feedback-gotcha");
    expect(plan.softDeletes).toEqual([
      { id: "1", key: "feedback-gotcha", supersededBy: "fact_gotcha", parkKey: "v2-duplicate-1-feedback-gotcha" },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  it("parks a soft-deleted twin on a key whose tombstone cannot resolve to the winner's page", async () => {
    // The reconciler resolves a tombstone to a page through the mirror's slug
    // rule, which strips type prefixes: left on `feedback-gotcha`, the twin's
    // tombstone would find fact_gotcha.md — the page the winning row owns.
    const { mirrorFileNameFor } = await import("../../src/services/contextMirror.js");
    const plan = planStoreMigration([row("1", "feedback-gotcha", "feedback"), row("2", "feedback_gotcha", "feedback")], map);
    const park = plan.softDeletes[0].parkKey;
    expect(mirrorFileNameFor("fact", park)).not.toBe("fact_gotcha.md");
    expect(mirrorFileNameFor("fact", park)).not.toBe(mirrorFileNameFor("fact", "feedback-gotcha"));
  });

  it("refuses when two live rows want one key and neither matches exactly", () => {
    const plan = planStoreMigration([row("1", "feedback-gotcha", "feedback"), row("2", "Feedback-Gotcha", "feedback")], map);
    expect(plan.updates.every((u) => u.toKey === u.fromKey)).toBe(true);
    expect(plan.softDeletes).toEqual([]);
    expect(plan.conflicts).toHaveLength(1);
  });

  it("prefers an exact old-name match over a derived one", () => {
    const twoClaims: MapEntry[] = [
      { oldStem: "feedback_sample_elevated_shell", oldName: "feedback_sample_elevated_shell", newStem: "methodology_sample_elevated_shell", newType: "methodology" },
      { oldStem: "feedback_wsl2_no_uac_elevation", oldName: "sample-elevated-shell", newStem: "methodology_wsl2_no_uac_elevation", newType: "methodology" },
    ];
    const plan = planStoreMigration([row("1", "sample-elevated-shell", "feedback")], twoClaims);
    expect(plan.updates[0].toKey).toBe("methodology_wsl2_no_uac_elevation");
    expect(plan.unmatched).toEqual([]);
  });

  it("matches a path-like key by its last segment, as the mirror's slug rule does", () => {
    const withSlash: MapEntry[] = [{ oldStem: "project_electron_surface", oldName: "project_electron_surface", newStem: "fact_electron_surface", newType: "fact" }];
    const plan = planStoreMigration([row("1", "project/argusde/electron-surface", "project")], withSlash);
    expect(plan.updates[0].toKey).toBe("fact_electron_surface");
  });

  it("does not re-key onto a key held by a row that is not moving", () => {
    const plan = planStoreMigration([row("1", "feedback_gotcha", "feedback"), row("2", "fact_gotcha", null, ["session"])], map);
    expect(plan.updates.find((u) => u.id === "1")?.toKey).toBe("feedback_gotcha");
    expect(plan.conflicts).toHaveLength(1);
  });

  it("replaces every legacy tag with the new type exactly once", () => {
    const plan = planStoreMigration([row("1", "feedback_gotcha", "feedback", ["feedback", "project", "fact", "x"])], map);
    expect(plan.updates[0].tags).toEqual(["fact", "x"]);
  });
});
