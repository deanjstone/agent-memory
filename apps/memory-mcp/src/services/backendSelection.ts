// Which backend the stdio entrypoints talk to. Split out of index.ts purely so
// it can be tested: the dangerous failure mode is defaulting to the Worker,
// which before argus#252's data migration would point every live Claude Code
// session at an empty D1 database.
//
// Opt-in by design. Until cutover sets both variables, stdio keeps its existing
// Supabase path exactly as before.
//
// Returns the service itself rather than a label, so index.ts, reconcile.ts and
// reindex.ts never branch on which backend they got (argus#568).
import type { MemoryService } from "../types.js";
import * as supabaseMemoryService from "./supabase.js";
import { createHttpMemoryService } from "./httpMemoryService.js";

export interface SelectedMemoryService {
  service: MemoryService;
  /** For log lines only: "Supabase" or "Worker at <url>". Never carries the token. */
  description: string;
}

export function selectMemoryService(
  env: Record<string, string | undefined>,
  opts: { fetchImpl?: typeof fetch } = {}
): SelectedMemoryService {
  const baseUrl = env.MEMORY_WORKER_URL?.trim();
  const token = env.MEMORY_WORKER_TOKEN?.trim();

  // Both, or neither. A half-configured worker falls back rather than either
  // failing startup or — far worse — calling the worker unauthenticated.
  if (baseUrl && token) {
    return {
      service: createHttpMemoryService({ baseUrl, token, fetchImpl: opts.fetchImpl }),
      description: `Worker at ${baseUrl}`,
    };
  }

  return { service: supabaseMemoryService, description: "Supabase" };
}
