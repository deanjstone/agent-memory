// memory-mcp#114. The memories a search hit links to and the memories that link to it,
// resolved by the same markdown link resolver the graph uses. Pure: the caller supplies the
// store, so the Worker and stdio share it.
import type { Memory } from "../types.js";
import { linkTargets, memoryNameResolver, titleOf } from "./memoryGraph.js";

export interface Neighbour {
  key: string;
  title: string;
}

export interface HitNeighbours {
  linksTo: Neighbour[];
  linkedFrom: Neighbour[];
}

/**
 * For each hit, up to `perDirection` memories it links to and up to `perDirection` that link to
 * it. A link naming nothing in `store` is dropped, and so is a self-link. Hits keep their order.
 */
export function hydrateNeighbours(
  hits: readonly Memory[],
  store: readonly Memory[],
  perDirection: number
): Map<string, HitNeighbours> {
  const resolve = memoryNameResolver([...store]);
  const byKey = new Map(store.map((memory) => [memory.key, memory]));

  // Each stored memory's resolved outgoing targets, computed once.
  const targetsByKey = new Map<string, string[]>();
  for (const memory of store) {
    const targets = new Set<string>();
    for (const name of linkTargets(memory.content)) {
      const target = resolve(name);
      if (target !== null && target !== memory.key) targets.add(target);
    }
    targetsByKey.set(memory.key, [...targets]);
  }

  const neighbourOf = (key: string): Neighbour => {
    const memory = byKey.get(key);
    return { key, title: memory ? titleOf(memory) : key };
  };

  const result = new Map<string, HitNeighbours>();
  for (const hit of hits) {
    const linksTo = (targetsByKey.get(hit.key) ?? []).slice(0, perDirection).map(neighbourOf);
    const linkedFrom = store
      .filter((memory) => memory.key !== hit.key && (targetsByKey.get(memory.key) ?? []).includes(hit.key))
      .slice(0, perDirection)
      .map((memory) => neighbourOf(memory.key));
    result.set(hit.key, { linksTo, linkedFrom });
  }
  return result;
}
