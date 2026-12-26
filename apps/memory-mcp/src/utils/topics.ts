// Topic slugs for the flat MEMORY/ layout (context#316, ADR-009). One concept
// replaces the old theme: a memory lists the topics it belongs to in its own
// frontmatter and the vault pipeline builds the hubs from that.
//
// Takes zod-free, filesystem-free input so the Worker bundle and the stdio
// mirror can share it.
import { MAX_TOPIC_SLUG_LENGTH, MAX_TOPICS_PER_MEMORY, TOPIC_SLUG_PATTERN } from "../constants.js";

/** Why `slug` is not a usable topic, or null when it is. */
export function topicSlugError(slug: string): string | null {
  if (slug.length === 0 || slug.length > MAX_TOPIC_SLUG_LENGTH || !TOPIC_SLUG_PATTERN.test(slug)) {
    return (
      `"${slug}" is not a valid topic slug — use lowercase letters and digits joined by single hyphens ` +
      `(e.g. "homelab", "ci-runners"), at most ${MAX_TOPIC_SLUG_LENGTH} characters`
    );
  }
  return null;
}

/**
 * A caller's topic input as a clean list: a single slug or a list, trimmed,
 * lowercased, de-duplicated in first-seen order, empties dropped. Does not
 * validate — the tool layer rejects bad slugs with topicSlugError, and a value
 * read back from a hand-edited page is kept as it is rather than lost.
 */
export function normalizeTopics(input: string | readonly string[] | null | undefined): string[] {
  if (input === undefined || input === null) return [];
  const items = typeof input === "string" ? [input] : input;
  return [...new Set(items.map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

export { MAX_TOPICS_PER_MEMORY };
