// Plans the store backfill of memory topics from the vault's pages (argus#1048).
// Pure: store rows and the vault's pages in, a list of per-row topic writes out.
// The I/O lives in backfill-topics.ts.
//
// The vault is authoritative for topics (ADR-009: a page lists its own `topics:`
// and the hubs are generated from them), so a row's topics become its page's.
// Only the topics change; the body, hash and updated_at are left alone by the
// Worker's setMemoryTopics, so the store→files reconciler sees nothing to stage.
//
// scripts/ cannot import src/ (see memoryStore.ts), so the slug rules below copy
// src/constants.ts and test/node/backfillTopicsPlan.test.ts pins them together.
// The mirror's file-name rule is passed in for the same reason.

export const BACKFILL_TOPIC_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const BACKFILL_MAX_TOPIC_SLUG_LENGTH = 64;
export const BACKFILL_MAX_TOPICS = 5;

export interface BackfillRow {
  key: string;
  type: string | null;
  topics: string[] | null;
}

export interface BackfillPage {
  stem: string;
  // Frontmatter `name`; 12 of the vault's pages disagree with their stem
  // (contextReindex.ts), so a row matches by either.
  name: string;
  topics: string[];
}

export interface TopicWrite {
  key: string;
  topics: string[];
}

export interface TopicBackfillPlan {
  writes: TopicWrite[];
  unchanged: number;
  untypedRows: number;
  rowsWithoutPage: string[];
  pagesWithoutRow: string[];
  pagesWithoutTopics: string[];
  droppedSlugs: { stem: string; slug: string }[];
}

function cleanTopics(page: BackfillPage, dropped: { stem: string; slug: string }[]): string[] {
  const seen = new Set<string>();
  for (const raw of page.topics) {
    const slug = raw.trim().toLowerCase();
    if (!slug) continue;
    if (slug.length > BACKFILL_MAX_TOPIC_SLUG_LENGTH || !BACKFILL_TOPIC_SLUG_PATTERN.test(slug)) {
      dropped.push({ stem: page.stem, slug: raw });
      continue;
    }
    seen.add(slug);
  }
  return [...seen].slice(0, BACKFILL_MAX_TOPICS);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((slug) => b.includes(slug));
}

export function planTopicBackfill(
  rows: readonly BackfillRow[],
  pages: readonly BackfillPage[],
  stemFor: (type: string, key: string) => string
): TopicBackfillPlan {
  const byIdentity = new Map<string, BackfillPage>();
  for (const page of pages) {
    byIdentity.set(page.stem, page);
    if (page.name !== page.stem && !byIdentity.has(page.name)) byIdentity.set(page.name, page);
  }

  const claimed = new Set<string>();
  const droppedSlugs: { stem: string; slug: string }[] = [];
  const writes: TopicWrite[] = [];
  const rowsWithoutPage: string[] = [];
  const pagesWithoutTopics: string[] = [];
  let unchanged = 0;
  let untypedRows = 0;

  for (const row of [...rows].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    if (!row.type) {
      untypedRows += 1;
      continue;
    }
    const page = byIdentity.get(stemFor(row.type, row.key)) ?? byIdentity.get(row.key);
    if (!page) {
      rowsWithoutPage.push(row.key);
      continue;
    }
    claimed.add(page.stem);
    const topics = cleanTopics(page, droppedSlugs);
    if (topics.length === 0) {
      pagesWithoutTopics.push(page.stem);
      continue;
    }
    if (row.topics && sameSet(row.topics, topics)) unchanged += 1;
    else writes.push({ key: row.key, topics });
  }

  const pagesWithoutRow = [...new Set(pages.map((page) => page.stem))].filter((stem) => !claimed.has(stem)).sort();
  return { writes, unchanged, untypedRows, rowsWithoutPage, pagesWithoutRow, pagesWithoutTopics, droppedSlugs };
}
