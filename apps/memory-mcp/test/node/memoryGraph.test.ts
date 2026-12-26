import { describe, expect, it } from "vitest";
import { TOPIC_EDGE_CAP, buildMemoryGraph } from "../../src/utils/memoryGraph.js";
import type { Memory } from "../../src/types.js";

function memory(key: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id: key,
    key,
    content: "",
    tags: [],
    type: "fact",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

describe("buildMemoryGraph nodes", () => {
  it("carries id, title, type, topics and updated, and never the body", () => {
    const graph = buildMemoryGraph([
      memory("project/x/status", { content: "# Status of X\n\nbody text", tags: ["fact"], topics: ["argus"], type: "fact" }),
    ]);
    expect(graph.nodes).toEqual([
      { id: "project/x/status", title: "Status of X", type: "fact", topics: ["argus"], updated: "2026-01-02T00:00:00Z", status: null, stale_after: null, superseded_by: null, superseded_at: null },
    ]);
    expect(JSON.stringify(graph)).not.toContain("body text");
  });

  it("falls back to the key when the body has no usable first line, and keeps a null type", () => {
    const graph = buildMemoryGraph([memory("k1", { content: "   \n\n", type: null })]);
    expect(graph.nodes[0]).toMatchObject({ id: "k1", title: "k1", type: null });
  });

  it("truncates a long first line", () => {
    const graph = buildMemoryGraph([memory("k1", { content: "x".repeat(300) })]);
    expect(graph.nodes[0].title.length).toBeLessThanOrEqual(80);
  });
});

describe("buildMemoryGraph links", () => {
  it("resolves a markdown link by key, by key slug and by mirror file name", () => {
    const graph = buildMemoryGraph([
      memory("a", { content: "see [b](b.md), [c](fact_c_thing.md) and [d](d_thing.md)" }),
      memory("b"),
      memory("project/c-thing", { type: "fact" }),
      memory("d_thing", { type: "decision" }),
    ]);
    const targets = graph.links.filter((l) => l.kind === "link").map((l) => l.target).sort();
    expect(targets).toEqual(["b", "d_thing", "project/c-thing"]);
    expect(graph.stats.links.unresolved).toBe(0);
  });

  it("ignores case and heading suffixes", () => {
    const graph = buildMemoryGraph([memory("a", { content: "[B](B.md) [b again](b.md#section)" }), memory("b")]);
    expect(graph.links.filter((l) => l.kind === "link")).toEqual([{ source: "a", target: "b", kind: "link" }]);
    expect(graph.stats.links.references).toBe(2);
    expect(graph.stats.links.resolved).toBe(2);
  });

  it("does not read [[wikilinks]] as links", () => {
    const graph = buildMemoryGraph([memory("a", { content: "see [[b]] and [[ghost]]" }), memory("b")]);
    expect(graph.links).toEqual([]);
    expect(graph.stats.links).toEqual({ references: 0, resolved: 0, unresolved: 0, edges: 0 });
  });

  it("resolves a markdown link by its file name, with a folder, an anchor or a title as text (argus#1128)", () => {
    const graph = buildMemoryGraph([
      memory("a", {
        content:
          "see [B](b.md), [C](../MEMORY/fact_c_thing.md#a-heading) and [the d page](./d_thing.md) " +
          "but not [web](https://example.com/b.md), an ![image](b.md) or a [session](../SESSIONS/2026-11-02-x.md)",
      }),
      memory("b"),
      memory("project/c-thing", { type: "fact" }),
      memory("d_thing", { type: "decision" }),
    ]);
    const targets = graph.links.filter((l) => l.kind === "link").map((l) => l.target).sort();
    expect(targets).toEqual(["b", "d_thing", "project/c-thing"]);
    expect(graph.stats.links.references).toBe(4);
    expect(graph.stats.links.resolved).toBe(3);
  });

  it("counts unresolved references and emits no edge for them", () => {
    const graph = buildMemoryGraph([memory("a", { content: "[one](nowhere.md) [two](nowhere.md) [three](also-nowhere.md)" })]);
    expect(graph.links).toEqual([]);
    expect(graph.stats.links).toEqual({ references: 3, resolved: 0, unresolved: 3, edges: 0 });
  });

  it("drops self links from the edges but still counts them as resolved references", () => {
    const graph = buildMemoryGraph([memory("a", { content: "[a](a.md)" })]);
    expect(graph.links).toEqual([]);
    expect(graph.stats.links.resolved).toBe(1);
  });

  it("emits one edge per source/target pair however often it is referenced", () => {
    const graph = buildMemoryGraph([memory("a", { content: "[b](b.md) [b](b.md) [b](b.md)" }), memory("b")]);
    expect(graph.links).toHaveLength(1);
    expect(graph.stats.links).toMatchObject({ references: 3, resolved: 3, edges: 1 });
  });
});

describe("buildMemoryGraph topic edges", () => {
  it("connects memories that share a topic, once per pair", () => {
    const graph = buildMemoryGraph([
      memory("a", { topics: ["homelab", "ci"] }),
      memory("b", { topics: ["homelab", "ci"] }),
      memory("c", { topics: ["other"] }),
    ]);
    const topicEdges = graph.links.filter((l) => l.kind === "topic");
    expect(topicEdges).toHaveLength(1);
    expect(topicEdges[0]).toMatchObject({ source: "a", target: "b" });
  });

  it("keeps outdated memories as nodes but does not connect them through topics", () => {
    const graph = buildMemoryGraph([
      memory("current-a", { topics: ["homelab"] }),
      memory("current-b", { topics: ["homelab"] }),
      memory("old", {
        topics: ["homelab"],
        status: "superseded",
        stale_after: null,
        superseded_by: "current-a",
        superseded_at: "2026-12-01T00:00:00Z",
      }),
    ]);

    expect(graph.nodes.map((node) => node.id)).toContain("old");
    expect(graph.nodes.find((node) => node.id === "old")).toMatchObject({
      topics: [],
      status: "superseded",
      stale_after: null,
      superseded_by: "current-a",
      superseded_at: "2026-12-01T00:00:00Z",
    });
    expect(graph.links).toEqual([{ source: "current-a", target: "current-b", kind: "topic", topic: "homelab" }]);
  });

  it("skips a topic edge for a pair that already has a link edge", () => {
    const graph = buildMemoryGraph([
      memory("a", { content: "[b](b.md)", topics: ["t"] }),
      memory("b", { topics: ["t"] }),
    ]);
    expect(graph.links).toEqual([{ source: "a", target: "b", kind: "link" }]);
  });

  it("caps edges per topic so a big hub stays sparse, and reports the capped topic", () => {
    const members = Array.from({ length: 200 }, (_, i) => memory(`m${String(i).padStart(3, "0")}`, { topics: ["huge"] }));
    const graph = buildMemoryGraph(members);
    const topicEdges = graph.links.filter((l) => l.kind === "topic");
    expect(topicEdges.length).toBeLessThanOrEqual(TOPIC_EDGE_CAP);
    expect(topicEdges.length).toBeGreaterThan(0);
    expect(graph.stats.topics.capped).toEqual(["huge"]);
    expect(graph.stats.topics.cap).toBe(TOPIC_EDGE_CAP);
  });

  it("keeps a small hub fully connected enough to read as one cluster", () => {
    const graph = buildMemoryGraph(["a", "b", "c", "d"].map((k) => memory(k, { topics: ["tiny"] })));
    expect(graph.links.filter((l) => l.kind === "topic")).toHaveLength(6);
    expect(graph.stats.topics.capped).toEqual([]);
  });

  it("is deterministic regardless of input order", () => {
    const rows = ["c", "a", "b"].map((k) => memory(k, { topics: ["t"] }));
    expect(buildMemoryGraph(rows)).toEqual(buildMemoryGraph([...rows].reverse()));
  });
});

describe("buildMemoryGraph topic source", () => {
  it("reads topics from the topics column, never from tags", () => {
    const graph = buildMemoryGraph([
      memory("a", { tags: ["aquila", "source:claude-code"], topics: ["homelab"] }),
      memory("b", { tags: ["aquila"], topics: null }),
      memory("c", { tags: ["aquila"] }),
    ]);
    expect(graph.nodes.map((n) => n.topics)).toEqual([["homelab"], [], []]);
    expect(graph.links).toEqual([]);
  });

  it("de-duplicates a repeated topic on one memory", () => {
    const graph = buildMemoryGraph([memory("a", { topics: ["t", "t"] })]);
    expect(graph.nodes[0].topics).toEqual(["t"]);
  });
});
