// The memory graph the ops hub's Memory map draws (argus#1048): memories as
// nodes, markdown `[text](x.md)` links as edges, and faint topic edges between memories that
// share a topic. Pure and runtime-free so the Worker route and the tests share it.
import { mirrorFileNameFor } from "./mirrorFileName.js";
import { safeDecode } from "./wikilinks.js";
import type { Memory } from "../types.js";
import { isMemoryOutOfDate } from "./memoryStaleness.js";

/**
 * Most topic edges one topic may contribute. A hub of n memories would otherwise
 * add n(n-1)/2 edges: the 410-memory `fact` hub alone is ~84,000. Up to the cap a
 * topic is a full clique (a small hub reads as one cluster); past it the topic is
 * a chain through its most recently updated members, so it stays sparse and the
 * layout engine still pulls the hub together. Every capped topic is named in
 * `stats.topics.capped`.
 */
export const TOPIC_EDGE_CAP = 120;

const TITLE_MAX_LENGTH = 80;

export interface GraphNode {
  id: string;
  title: string;
  type: string | null;
  topics: string[];
  updated: string;
  status: string | null;
  stale_after: string | null;
  superseded_by: string | null;
  superseded_at: string | null;
}

export type GraphLink =
  | { source: string; target: string; kind: "link" }
  | { source: string; target: string; kind: "topic"; topic: string };

export interface MemoryGraph {
  nodes: GraphNode[];
  links: GraphLink[];
  stats: {
    nodes: number;
    links: { references: number; resolved: number; unresolved: number; edges: number };
    topics: { count: number; edges: number; cap: number; capped: string[] };
  };
}

export function titleOf(memory: Memory): string {
  const firstLine = memory.content
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  return firstLine ? firstLine.slice(0, TITLE_MAX_LENGTH) : memory.key;
}

function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

// Every name a `[text](x.md)` link may use for a memory: its key, the mirror file stem
// the vault links by (`fact_x` for a typed `project/x`), and the bare slug. The
// rows arrive sorted, so a name two memories share goes to the same one each time.
function buildResolver(memories: readonly Memory[]): (raw: string) => string | null {
  const byName = new Map<string, string>();
  const claim = (name: string, key: string) => {
    if (name && !byName.has(name)) byName.set(name, key);
  };
  for (const memory of memories) claim(memory.key.toLowerCase(), memory.key);
  for (const memory of memories) {
    if (memory.type) claim(mirrorFileNameFor(memory.type, memory.key).replace(/\.md$/, ""), memory.key);
  }
  for (const memory of memories) claim(slugOf(memory.key.split("/").filter(Boolean).pop() ?? memory.key), memory.key);

  return (raw) => {
    const name = raw.trim().toLowerCase().replace(/\.md$/, "");
    const lastSegment = name.split("/").filter(Boolean).pop() ?? name;
    return byName.get(name) ?? byName.get(slugOf(name)) ?? byName.get(slugOf(lastSegment)) ?? null;
  };
}

// The markdown form the vault uses (context#426, argus#1128): `[text](path/x.md#anchor)`.
// A wikilink is no longer a link (Cairn rename phase 5). An image (`![..](..)`) and a URL
// are not memory links; the file name is what resolves, so a `../MEMORY/` prefix
// or an anchor changes nothing.
const MARKDOWN_LINK = /(?<!!)\[[^\]\n]*\]\(<?([^)\s>]+?\.md)(?:#[^)\s>]*)?>?\)/g;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Every markdown link in a body, as the name its target is resolved by.
export function* linkTargets(content: string): Generator<string> {
  for (const match of content.matchAll(MARKDOWN_LINK)) {
    if (!URL_SCHEME.test(match[1])) yield safeDecode(match[1]).replace(/\.md$/, "");
  }
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * The memory a `[text](x.md)` link names, as the graph resolves it: the key, the mirror file stem,
 * or the bare slug. Null when it names none of `input`. A link the vault itself also resolves is
 * never null here unless it names a hand-written page, which the store cannot see (memory-mcp#120).
 */
export function memoryNameResolver(input: readonly Memory[]): (raw: string) => string | null {
  return buildResolver([...input].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
}

export function buildMemoryGraph(input: readonly Memory[]): MemoryGraph {
  const memories = [...input].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const resolve = buildResolver(memories);

  const nodes: GraphNode[] = memories.map((memory) => ({
    id: memory.key,
    title: titleOf(memory),
    type: memory.type,
    topics: isMemoryOutOfDate(memory) ? [] : [...new Set(memory.topics ?? [])],
    updated: memory.updated_at,
    status: memory.status ?? null,
    stale_after: memory.stale_after ?? null,
    superseded_by: memory.superseded_by ?? null,
    superseded_at: memory.superseded_at ?? null,
  }));

  const links: GraphLink[] = [];
  const seenPairs = new Set<string>();
  const seenLinks = new Set<string>();
  let references = 0;
  let resolved = 0;
  for (const memory of memories) {
    for (const name of linkTargets(memory.content)) {
      references += 1;
      const target = resolve(name);
      if (target === null) continue;
      resolved += 1;
      if (target === memory.key) continue;
      const directed = `${memory.key}\u0000${target}`;
      if (seenLinks.has(directed)) continue;
      seenLinks.add(directed);
      seenPairs.add(pairKey(memory.key, target));
      links.push({ source: memory.key, target, kind: "link" });
    }
  }
  const linkEdges = links.length;

  const membersByTopic = new Map<string, GraphNode[]>();
  const currentIds = new Set(memories.filter((memory) => !isMemoryOutOfDate(memory)).map((memory) => memory.key));
  for (const node of nodes) {
    if (!currentIds.has(node.id)) continue;
    for (const topic of node.topics) {
      const members = membersByTopic.get(topic);
      if (members) members.push(node);
      else membersByTopic.set(topic, [node]);
    }
  }

  const capped: string[] = [];
  for (const topic of [...membersByTopic.keys()].sort()) {
    const members = (membersByTopic.get(topic) as GraphNode[]).sort(
      (a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.id < b.id ? -1 : 1)
    );
    const add = (a: GraphNode, b: GraphNode): boolean => {
      const pair = pairKey(a.id, b.id);
      if (seenPairs.has(pair)) return false;
      seenPairs.add(pair);
      const [source, target] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
      links.push({ source, target, kind: "topic", topic });
      return true;
    };

    const cliqueSize = (members.length * (members.length - 1)) / 2;
    if (cliqueSize <= TOPIC_EDGE_CAP) {
      for (let i = 0; i < members.length; i += 1) {
        for (let j = i + 1; j < members.length; j += 1) add(members[i], members[j]);
      }
      continue;
    }
    capped.push(topic);
    let added = 0;
    for (let i = 0; i + 1 < members.length && added < TOPIC_EDGE_CAP; i += 1) {
      if (add(members[i], members[i + 1])) added += 1;
    }
  }

  return {
    nodes,
    links,
    stats: {
      nodes: nodes.length,
      links: { references, resolved, unresolved: references - resolved, edges: linkEdges },
      topics: { count: membersByTopic.size, edges: links.length - linkEdges, cap: TOPIC_EDGE_CAP, capped },
    },
  };
}
