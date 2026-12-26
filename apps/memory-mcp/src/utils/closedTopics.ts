// Closed topic list parsing and matching (memory-mcp#117, context#522).
//
// The cairn vault's docs/memory-topic-list.md is the sole source of truth for
// allowed memory topics. This module stays filesystem-free and zod-free so both
// the stdio server and any Worker-side code or tests can import it safely.
import { topicSlugError } from "./topics.js";

export const CAIRN_TOPIC_LIST_FILE = "docs/memory-topic-list.md";

export interface ClosedTopic {
  slug: string;
  parent: string | null;
  description: string;
  openWhen: string;
}

export type ClosedTopicListResult =
  | { ok: true; topics: ClosedTopic[] }
  | { ok: false; error: string };

const MAX_SUGGESTIONS = 5;

function stripBackticks(cell: string): string {
  const trimmed = cell.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;
  const inner = trimmed.endsWith("|") ? trimmed.slice(1, -1) : trimmed.slice(1);
  return inner.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/**
 * Parses the `## Topics` markdown table from the vault's docs/memory-topic-list.md.
 * Stops at the next level-2 heading so `## Hub mapping` and `## Roll-up by topic`
 * are never treated as valid topics.
 */
export function parseClosedTopicList(markdown: string): ClosedTopic[] {
  const lines = markdown.split(/\r?\n/);
  let inTopicsSection = false;
  const seen = new Set<string>();
  const topics: ClosedTopic[] = [];

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inTopicsSection) break;
      if (/^##\s+Topics\b/i.test(line)) inTopicsSection = true;
      continue;
    }
    if (!inTopicsSection) continue;

    const cells = splitTableRow(line);
    if (!cells || cells.length < 2 || isSeparatorRow(cells)) continue;

    const rawSlug = stripBackticks(cells[0]).toLowerCase();
    if (rawSlug === "topic" || topicSlugError(rawSlug) !== null || seen.has(rawSlug)) continue;
    seen.add(rawSlug);

    const rawParent = stripBackticks(cells[1]).toLowerCase();
    const parent =
      rawParent === "" || rawParent === "(area)" || topicSlugError(rawParent) !== null
        ? null
        : rawParent;

    topics.push({
      slug: rawSlug,
      parent,
      description: cells[2]?.trim() ?? "",
      openWhen: cells[3]?.trim() ?? "",
    });
  }

  return topics;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = new Array<number>(b.length + 1);

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function normalizedSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function scoreTopic(unknown: string, topic: ClosedTopic): number {
  const slug = topic.slug;
  let score = 0;

  if (slug.startsWith(unknown) || unknown.startsWith(slug)) {
    score += 1.4;
  } else if (slug.includes(unknown) || unknown.includes(slug)) {
    score += 1.1;
  }

  const queryTokens = unknown.split("-").filter(Boolean);
  const slugTokens = slug.split("-").filter(Boolean);
  const slugTokenSet = new Set(slugTokens);

  if (queryTokens.length > 0 && slugTokens.length > 0) {
    const shared = queryTokens.filter((t) => slugTokenSet.has(t)).length;
    const union = new Set([...queryTokens, ...slugTokens]).size;
    score += (shared / queryTokens.length) * 0.9 + (shared / union) * 0.4;

    let bestTokenSim = 0;
    for (const qt of queryTokens) {
      for (const st of slugTokens) {
        const sim = normalizedSimilarity(qt, st);
        if (sim > bestTokenSim) bestTokenSim = sim;
      }
    }
    score += bestTokenSim * 0.5;
  }

  score += normalizedSimilarity(unknown, slug) * 1.0;

  const metaWords = new Set(tokenizeWords(`${topic.description} ${topic.openWhen}`));
  if (queryTokens.length > 0 && metaWords.size > 0) {
    const metaHits = queryTokens.filter((t) => metaWords.has(t)).length;
    score += (metaHits / queryTokens.length) * 0.85;
  }

  return score;
}

/**
 * Returns up to `limit` valid topic slugs closest to `unknown`, ranked by
 * prefix/substring match, token overlap, edit similarity, and description match.
 */
export function closestValidTopics(
  unknown: string,
  valid: readonly ClosedTopic[],
  limit = MAX_SUGGESTIONS
): string[] {
  const needle = unknown.trim().toLowerCase();
  return [...valid]
    .map((topic) => ({
      slug: topic.slug,
      score: scoreTopic(needle, topic),
      distance: levenshtein(needle, topic.slug),
    }))
    .sort((a, b) => b.score - a.score || a.distance - b.distance || a.slug.localeCompare(b.slug))
    .slice(0, limit)
    .map((entry) => entry.slug);
}

/**
 * Validates `requested` topics against the closed topic list. Returns a clear
 * refusal message naming the unknown topic(s) and their closest valid matches,
 * or null when every topic is allowed.
 */
export function unknownTopicsError(
  requested: readonly string[],
  valid: readonly ClosedTopic[]
): string | null {
  const allowed = new Set(valid.map((topic) => topic.slug));
  const unknown = requested.filter((slug) => !allowed.has(slug));
  if (unknown.length === 0) return null;

  if (unknown.length === 1) {
    const slug = unknown[0];
    const suggestions = closestValidTopics(slug, valid);
    return (
      `Unknown topic "${slug}" — not on the closed topic list (${CAIRN_TOPIC_LIST_FILE}). ` +
      `Closest valid topics: ${suggestions.join(", ")}. Nothing was written.`
    );
  }

  const lines = unknown.map((slug) => {
    const suggestions = closestValidTopics(slug, valid);
    return `- "${slug}" — closest valid topics: ${suggestions.join(", ")}`;
  });
  return (
    `Unknown topics not on the closed topic list (${CAIRN_TOPIC_LIST_FILE}):\n` +
    `${lines.join("\n")}\n` +
    `Nothing was written.`
  );
}
