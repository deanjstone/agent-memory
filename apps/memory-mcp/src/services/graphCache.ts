// Caches the serialised memory graph (argus#1048). Building it reads every live
// memory, which is ~3 MB at today's size, so a warm isolate serves the last build
// for GRAPH_TTL_SECONDS rather than re-reading D1 on every page view. The cache is
// per-isolate and best-effort: a cold isolate just builds, and the ETag lets a
// client that already holds the same graph skip the body.
import { buildMemoryGraph } from "../utils/memoryGraph.js";
import type { Memory } from "../types.js";

export const GRAPH_TTL_SECONDS = 60;
// Well above today's ~200 rows. If a store ever fills it, the response says so
// (`truncated`) instead of quietly drawing a partial map.
export const GRAPH_MAX_NODES = 5000;

export interface CachedGraph {
  body: string;
  etag: string;
}

let cached: { expiresAt: number; value: CachedGraph } | null = null;

export function resetGraphCache(): void {
  cached = null;
}

async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `"${hex.slice(0, 32)}"`;
}

export async function getGraph(
  loadMemories: (limit: number) => Promise<Memory[]>,
  now: number = Date.now()
): Promise<CachedGraph> {
  if (cached && cached.expiresAt > now) return cached.value;
  const memories = await loadMemories(GRAPH_MAX_NODES);
  const graph = buildMemoryGraph(memories);
  const body = JSON.stringify({ ...graph, truncated: memories.length >= GRAPH_MAX_NODES });
  const value = { body, etag: await etagOf(body) };
  cached = { expiresAt: now + GRAPH_TTL_SECONDS * 1000, value };
  return value;
}
