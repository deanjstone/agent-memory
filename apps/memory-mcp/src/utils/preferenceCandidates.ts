// Same-topic candidates for a new preference (memory-mcp#8). Pure: the caller
// reads the store and runs the semantic search, this decides who counts. It has
// to load in the Worker bundle as well as stdio, so it touches neither a data
// layer nor the filesystem.
import {
  CAIRN_FALLBACK_TOPIC,
  MIRROR_DESCRIPTION_MAX_CHARS,
  PREFERENCE_SEMANTIC_MATCH,
  PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE,
} from "../constants.js";
import type { Memory, SearchResult } from "../types.js";

export interface PreferenceCandidate {
  key: string;
  description: string;
  // What made it a candidate, for the refusal text.
  reasons: string[];
}

/** First non-empty line of a body, capped at the mirror's description length. */
export function deriveDescription(content: string): string {
  const firstLine = content.split("\n").find((line) => line.trim().length > 0) ?? "";
  return firstLine.length > MIRROR_DESCRIPTION_MAX_CHARS
    ? `${firstLine.slice(0, MIRROR_DESCRIPTION_MAX_CHARS - 1)}…`
    : firstLine;
}

function shared(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): string[] {
  if (!a?.length || !b?.length) return [];
  const other = new Set(b);
  return a.filter((item) => other.has(item));
}

export interface FindPreferenceCandidatesInput {
  // The key being written, lowercased: never its own candidate.
  key: string;
  topics: readonly string[];
  appliesTo: readonly string[] | null | undefined;
  // Every stored row; only preferences are considered.
  stored: readonly Memory[];
  // Hits from a semantic search on the new body. Rows without a `similarity`
  // (a full-text fallback) add nothing.
  semantic: readonly SearchResult[];
}

export function findPreferenceCandidates(input: FindPreferenceCandidatesInput): PreferenceCandidate[] {
  const similarity = new Map<string, number>();
  for (const hit of input.semantic) {
    if (typeof hit.similarity === "number") similarity.set(hit.key, hit.similarity);
  }
  const newTopics = input.topics.filter((topic) => topic !== CAIRN_FALLBACK_TOPIC);

  const candidates: PreferenceCandidate[] = [];
  for (const row of input.stored) {
    if (row.type !== "preference" || row.key === input.key) continue;

    const reasons: string[] = [];
    const topics = shared(newTopics, row.topics?.filter((topic) => topic !== CAIRN_FALLBACK_TOPIC));
    if (topics.length) reasons.push(`shares ${topics.length === 1 ? "topic" : "topics"} ${topics.map((t) => `"${t}"`).join(", ")}`);

    const score = similarity.get(row.key);
    if (score !== undefined) {
      const scopes = shared(input.appliesTo, row.applies_to);
      const needed = scopes.length ? PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE : PREFERENCE_SEMANTIC_MATCH;
      if (score >= needed) reasons.push(`semantic match ${score.toFixed(2)}${scopes.length ? ` with shared scope ${scopes.map((s) => `"${s}"`).join(", ")}` : ""}`);
    }

    if (reasons.length) candidates.push({ key: row.key, description: deriveDescription(row.content), reasons });
  }
  return candidates;
}
