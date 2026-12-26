import { describe, expect, it } from "vitest";
import { MAX_TOPICS_PER_MEMORY, TOPIC_SLUG_PATTERN } from "../../src/constants.js";
import { mirrorFileNameFor } from "../../src/utils/mirrorFileName.js";
import {
  BACKFILL_MAX_TOPICS,
  BACKFILL_TOPIC_SLUG_PATTERN,
  planTopicBackfill as plan,
  type BackfillPage,
  type BackfillRow,
} from "../../scripts/backfillTopicsPlan.js";

// scripts/ cannot import src/ (see memoryStore.ts), so the plan carries its own
// copy of the slug rules and takes the mirror's file-name rule as an argument.
const stemFor = (type: string, key: string) => mirrorFileNameFor(type, key).replace(/\.md$/, "");
const planTopicBackfill = (rows: BackfillRow[], pages: BackfillPage[]) => plan(rows, pages, stemFor);

describe("backfill rules stay in step with src/constants.ts", () => {
  it("uses the same slug pattern and topic cap", () => {
    expect(BACKFILL_TOPIC_SLUG_PATTERN.source).toBe(TOPIC_SLUG_PATTERN.source);
    expect(BACKFILL_MAX_TOPICS).toBe(MAX_TOPICS_PER_MEMORY);
  });
});

const row = (key: string, type: string | null, topics: string[] | null = null): BackfillRow => ({ key, type, topics });
const page = (stem: string, topics: string[], name = stem): BackfillPage => ({ stem, name, topics });

describe("planTopicBackfill", () => {
  it("writes a page's topics to the row its stem names", () => {
    const plan = planTopicBackfill([row("project/x", "fact")], [page("fact_x", ["argus", "ci"])]);
    expect(plan.writes).toEqual([{ key: "project/x", topics: ["argus", "ci"] }]);
  });

  it("matches a page by its frontmatter name when the stem differs", () => {
    const plan = planTopicBackfill([row("project/x", "fact")], [page("fact_renamed", ["argus"], "fact_x")]);
    expect(plan.writes).toEqual([{ key: "project/x", topics: ["argus"] }]);
  });

  it("skips a row that already holds the same topics, in any order", () => {
    const plan = planTopicBackfill([row("k", "fact", ["b", "a"])], [page("fact_k", ["a", "b"])]);
    expect(plan.writes).toEqual([]);
    expect(plan.unchanged).toBe(1);
  });

  it("replaces differing topics (the vault is authoritative)", () => {
    const plan = planTopicBackfill([row("k", "fact", ["old"])], [page("fact_k", ["new"])]);
    expect(plan.writes).toEqual([{ key: "k", topics: ["new"] }]);
  });

  it("reports rows with no page, untyped rows and pages with no row, and writes none of them", () => {
    const plan = planTopicBackfill(
      [row("has-no-page", "fact"), row("session-extract", null)],
      [page("fact_orphan", ["a"])]
    );
    expect(plan.writes).toEqual([]);
    expect(plan.rowsWithoutPage).toEqual(["has-no-page"]);
    expect(plan.untypedRows).toBe(1);
    expect(plan.pagesWithoutRow).toEqual(["fact_orphan"]);
  });

  it("ignores a page with no topics and drops invalid or surplus slugs", () => {
    const plan = planTopicBackfill(
      [row("a", "fact"), row("b", "fact")],
      [page("fact_a", []), page("fact_b", ["ok", "Bad Slug", "c", "d", "e", "f", "g"])]
    );
    expect(plan.writes).toEqual([{ key: "b", topics: ["ok", "c", "d", "e", "f"] }]);
    expect(plan.pagesWithoutTopics).toEqual(["fact_a"]);
  });
});
