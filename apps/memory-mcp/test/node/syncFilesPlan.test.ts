// The SessionStart files→store sync's planner (argus#747, argus#749). Pure:
// pages, live rows and tombstones in, the writes to make out.
//
// It used to upsert every MEMORY page under its frontmatter `name` with no
// `type`. A page whose `name` is not its typed row's key therefore produced an
// untyped duplicate row on every session start, and because an upsert clears
// `deleted_at`, a forgotten key came back the next session (argus#747). It also
// wrote all ~80 pages one round-trip at a time, ~160 s a pass (argus#749).
import { describe, expect, it } from "vitest";
import { parseSyncPage as parse, planSync as plan_, type SyncInput, type SyncRow } from "../../scripts/syncFilesPlan.js";
import { readFrontmatter } from "../../src/utils/frontmatter.js";
import { mirrorFileNameFor } from "../../src/utils/mirrorFileName.js";

// The runtime script passes the same two modules, compiled beside it.
const parseSyncPage = (file: string, raw: string, modifiedAtMs = 0) => parse(file, readFrontmatter(raw), modifiedAtMs);
const planSync = (input: Omit<SyncInput, "fileNameFor">) => plan_({ ...input, fileNameFor: mirrorFileNameFor });

function page(stem: string, frontmatter: Record<string, string>, body: string, modifiedAtMs = 0) {
  const fm = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  const parsed = parseSyncPage(`${stem}.md`, `---\n${fm}\n---\n\n${body}\n`, modifiedAtMs);
  if (!parsed) throw new Error(`fixture ${stem} did not parse`);
  return parsed;
}

function row(key: string, type: SyncRow["type"], content: string, tags?: string[], updatedAt?: string): SyncRow {
  return { key, type, content, tags: tags ?? (type ? [type, "source:stdio"] : []), updated_at: updatedAt };
}

describe("parseSyncPage", () => {
  it("skips a page with no memory type, so it can never become an untyped row", () => {
    expect(parseSyncPage("notes.md", "---\nname: notes\n---\n\nBody.\n")).toBeNull();
    expect(parseSyncPage("old.md", "---\nname: old\ntype: feedback\n---\n\nBody.\n")).toBeNull();
  });

  it("skips a page with an empty body", () => {
    expect(parseSyncPage("fact_x.md", "---\nname: fact_x\ntype: fact\n---\n\n")).toBeNull();
  });

  it("carries the page's last-modified time so the planner can compare it with the row", () => {
    expect(parseSyncPage("fact_x.md", "---\ntype: fact\n---\n\nBody.\n", 1766800426000)).toMatchObject({
      modifiedAtMs: 1766800426000,
    });
  });

  it("falls back to the stem when the page has no name", () => {
    expect(parseSyncPage("fact_x.md", "---\ntype: fact\n---\n\nBody.\n")).toMatchObject({
      stem: "fact_x",
      name: "fact_x",
    });
  });
});

describe("planSync", () => {
  it("matches a page to its typed row when the page's name is not the row's key", () => {
    // Live case: page preference_example_tables.md is the mirror of
    // `preferences/example-tables`. The old sync created an untyped row
    // keyed `preference_example_tables` beside it.
    const plan = planSync({
      pages: [page("preference_example_tables", { name: "preference_example_tables", type: "preference" }, "Same.")],
      rows: [row("preferences/example-tables", "preference", "Same.")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.unchanged).toBe(1);
  });

  it("updates a changed page under its typed row's own key, type and tags", () => {
    const plan = planSync({
      pages: [page("fact_c_drive_full", { name: "fact_c_drive_full", type: "fact" }, "New body.")],
      rows: [row("example-theme-six/c-drive-full", "fact", "Old body.", ["fact", "source:stdio", "critical"])],
      tombstones: [],
    });

    expect(plan.writes).toEqual([
      {
        key: "example-theme-six/c-drive-full",
        content: "New body.",
        tags: ["fact", "source:stdio", "critical"],
        type: "fact",
        lifecycle: { status: null, stale_after: null, superseded_by: null, superseded_at: null },
        change: "updated",
      },
    ]);
  });

  it("leaves a row updated after its page was last published alone", () => {
    // Live 27 Dec 2026: memory_remember updated the row at 11:53:46 AEDT; the
    // mirror publish took until 11:54:27. A session-start sync in between saw
    // the older page body and overwrote the newer row with it.
    const plan = planSync({
      pages: [page("fact_racing", { name: "fact_racing", type: "fact" }, "Old body.", Date.parse("2026-12-27T00:53:40Z"))],
      rows: [row("fact_racing", "fact", "New body.", undefined, "2026-12-27T00:53:46Z")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.skipped).toEqual([{ file: "fact_racing.md", key: "fact_racing", reason: "row-newer" }]);
  });

  it("updates a row from a page edited in the vault after the row was last updated", () => {
    const plan = planSync({
      pages: [page("fact_vault_edit", { name: "fact_vault_edit", type: "fact" }, "Edited in vault.", Date.parse("2026-12-27T00:54:30Z"))],
      rows: [row("fact_vault_edit", "fact", "Stored body.", undefined, "2026-12-27T00:53:46Z")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([
      {
        key: "fact_vault_edit",
        content: "Edited in vault.",
        tags: ["fact", "source:stdio"],
        type: "fact",
        lifecycle: { status: null, stale_after: null, superseded_by: null, superseded_at: null },
        change: "updated",
      },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("syncs lifecycle-only changes from frontmatter to the store", () => {
    const plan = planSync({
      pages: [page("fact_old", {
        name: "fact_old",
        type: "fact",
        status: "superseded",
        stale_after: "2026-12-01",
        superseded_by: "fact_new",
        superseded_at: "2026-12-01T12:00:00Z",
      }, "Same body.")],
      rows: [row("fact_old", "fact", "Same body.")],
      tombstones: [],
    });

    expect(plan.writes[0].lifecycle).toEqual({
      status: "superseded",
      stale_after: "2026-12-01",
      superseded_by: "fact_new",
      superseded_at: "2026-12-01T12:00:00Z",
    });
  });

  it("matches a pre-v2 page whose name is the store key itself", () => {
    const plan = planSync({
      pages: [page("fact_git_identity", { name: "example-theme-one/git-identity", type: "fact" }, "Body.")],
      rows: [row("example-theme-one/git-identity", "fact", "Body.")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.unchanged).toBe(1);
  });

  it("writes nothing for a page whose body already matches its row", () => {
    const plan = planSync({
      pages: [page("pattern_a", { name: "pattern_a", type: "pattern" }, "Body.")],
      rows: [row("pattern_a", "pattern", "Body.\n")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([]);
  });

  it("never revives a forgotten typed key whose page is still on disk", () => {
    // memory_forget tombstoned the row; the reconciler has not yet removed the
    // page. The old sync's upsert cleared deleted_at and undid the forget.
    const plan = planSync({
      pages: [page("decision_x", { name: "decision_x", type: "decision" }, "Body.")],
      rows: [],
      tombstones: [{ key: "decisions/x", type: "decision" }],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.skipped).toEqual([{ file: "decision_x.md", key: "decisions/x", reason: "tombstoned" }]);
  });

  it("never revives a forgotten untyped key that shares a page's name", () => {
    // argus#742 will forget strays such as `pattern_sample`, whose page no typed
    // row claims. That forget has to stick.
    const plan = planSync({
      pages: [page("pattern_sample", { name: "pattern_sample", type: "pattern" }, "Store moved on.")],
      rows: [],
      tombstones: [{ key: "pattern_sample", type: null }],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["tombstoned"]);
  });

  it("leaves a live untyped row alone instead of refreshing or retyping it", () => {
    const plan = planSync({
      pages: [page("pattern_sample", { name: "pattern_sample", type: "pattern" }, "Store moved on.")],
      rows: [row("pattern_sample", null, "Older body.")],
      tombstones: [],
    });

    expect(plan.writes).toEqual([]);
    expect(plan.skipped).toEqual([{ file: "pattern_sample.md", key: "pattern_sample", reason: "untyped-row" }]);
  });

  it("creates a page no row claims as a typed row keyed on its stem", () => {
    // The stem round-trips through the mirror's file-name rule, so the new row
    // matches its own page next run. Same rule as the reindex.
    const plan = planSync({
      pages: [page("fact_hand_made", { name: "fact-hand-made", type: "fact", critical: "true" }, "Body.")],
      rows: [],
      tombstones: [],
    });

    expect(plan.writes).toEqual([
      { key: "fact_hand_made", content: "Body.", tags: ["fact", "critical"], type: "fact", lifecycle: { status: null, stale_after: null, superseded_by: null, superseded_at: null }, change: "created" },
    ]);
  });

  it("gives every write a type", () => {
    const plan = planSync({
      pages: [
        page("fact_a", { name: "fact_a", type: "fact" }, "New."),
        page("fact_b", { name: "fact_b", type: "fact" }, "New."),
      ],
      rows: [row("fact_a", "fact", "Old.")],
      tombstones: [],
    });

    expect(plan.writes).toHaveLength(2);
    for (const write of plan.writes) expect(write.type).toBe("fact");
  });

  it("creates nothing when a listing may have been truncated", () => {
    // PostgREST caps a response at 1000 rows. A row missing from a capped
    // listing would look unclaimed, and its page would be created as a
    // duplicate. Updates to rows that were matched are still safe.
    const rows = Array.from({ length: 1000 }, (_, i) => row(`fact_${i}`, "fact", "Body."));
    const plan = planSync({
      pages: [page("fact_new", { name: "fact_new", type: "fact" }, "Body."), page("fact_1", { name: "fact_1", type: "fact" }, "Changed.")],
      rows,
      tombstones: [],
    });

    expect(plan.writes.map((w) => [w.key, w.change])).toEqual([["fact_1", "updated"]]);
    expect(plan.createsHeld).toBe(true);
  });
});
