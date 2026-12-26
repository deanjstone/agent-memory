// memory-mcp#119: pure link composition, source parsing, search-based related
// memory filtering, 5 KB cap budgeting, and pending URL/session link upgrades.
import { describe, expect, it } from "vitest";
import {
  extractPendingLinks,
  fitLinksSection,
  formatIssueLine,
  formatSessionLine,
  parseSourceIssue,
  replacePendingLinks,
  resolveRelatedMemories,
  splitLinksSection,
} from "../../src/utils/memoryLinks.js";
import { markdownFileRefs, wikilinkRefs } from "../../src/utils/wikilinks.js";
import type { Memory, SearchResult } from "../../src/types.js";

function mem(
  key: string,
  opts: Partial<Memory> = {}
): Memory {
  return {
    id: `id-${key}`,
    key,
    content: opts.content ?? `Title for ${key}\n\nDetails.`,
    tags: opts.tags ?? [],
    type: opts.type === undefined ? "fact" : opts.type,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    content_hash: null,
    applies_to: null,
    topics: null,
    ...opts,
  };
}

describe("parseSourceIssue", () => {
  it("parses a GitHub issue URL and strips trailing slash, query and fragment", () => {
    expect(parseSourceIssue("https://github.com/deanjstone/agent-memory/issues/119/?foo=1#issuecomment-2")).toEqual({
      owner: "deanjstone",
      repo: "agent-memory",
      kind: "issues",
      number: 119,
      url: "https://github.com/deanjstone/agent-memory/issues/119",
      label: "deanjstone/agent-memory#119",
    });
  });

  it("parses a GitHub PR URL", () => {
    expect(parseSourceIssue("https://github.com/deanjstone/agent-memory/pull/42")).toEqual({
      owner: "deanjstone",
      repo: "agent-memory",
      kind: "pull",
      number: 42,
      url: "https://github.com/deanjstone/agent-memory/pull/42",
      label: "deanjstone/agent-memory#42",
    });
  });

  it("parses owner/repo#N shorthand into a canonical GitHub issue URL", () => {
    expect(parseSourceIssue("deanjstone/agent-memory#119")).toEqual({
      owner: "deanjstone",
      repo: "agent-memory",
      kind: "issues",
      number: 119,
      url: "https://github.com/deanjstone/agent-memory/issues/119",
      label: "deanjstone/agent-memory#119",
    });
  });

  it.each(["", "119", "#119", "https://example.com/a/b/issues/1", "not a url", "owner/repo#0"])(
    "rejects invalid source_issue %j",
    (raw) => {
      expect(parseSourceIssue(raw)).toBeNull();
    }
  );
});

describe("splitLinksSection", () => {
  it("splits a trailing managed ## Links section from the body", () => {
    const content = [
      "Core memory body.",
      "",
      "## Links",
      "",
      "- Related: [Alpha](fact_alpha.md)",
      "- Session: [2026-12-08-abc](../SESSIONS/2026-12-08-abc.md)",
      "- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)",
    ].join("\n");

    const parsed = splitLinksSection(content);
    expect(parsed.body).toBe("Core memory body.");
    expect(parsed.links).toEqual({
      relatedLine: "[Alpha](fact_alpha.md)",
      session: { kind: "page", label: "2026-12-08-abc", path: "../SESSIONS/2026-12-08-abc.md" },
      issue: {
        kind: "url",
        ref: {
          owner: "deanjstone",
          repo: "agent-memory",
          kind: "issues",
          number: 119,
          url: "https://github.com/deanjstone/agent-memory/issues/119",
          label: "deanjstone/agent-memory#119",
        },
      },
    });
  });

  it("parses unmirrored session id and mirrored issue page", () => {
    const content = [
      "Body.",
      "",
      "## Links",
      "",
      "- Related: none",
      "- Session: `sess-uuid-1` (unmirrored)",
      "- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)",
    ].join("\n");

    const parsed = splitLinksSection(content);
    expect(parsed.body).toBe("Body.");
    expect(parsed.links?.session).toEqual({ kind: "unmirrored", sessionId: "sess-uuid-1" });
    expect(parsed.links?.issue).toEqual({
      kind: "page",
      label: "deanjstone/agent-memory#119",
      path: "../ISSUES/agent-memory-119.md",
    });
  });

  it("returns null links when there is no trailing managed ## Links section", () => {
    const content = "Body with ## Links in prose.\n\nMore prose.";
    const parsed = splitLinksSection(content);
    expect(parsed.body).toBe(content);
    expect(parsed.links).toBeNull();
  });

  it("reads a managed block missing its session line as session unknown, keeping the issue", () => {
    const content = [
      "Body.",
      "",
      "## Links",
      "",
      "- Related: none",
      "- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)",
    ].join("\n");

    const parsed = splitLinksSection(content);
    expect(parsed.body).toBe("Body.");
    expect(parsed.links?.session).toEqual({ kind: "unknown" });
    expect(parsed.links?.issue.kind).toBe("url");
  });

  it("reads a managed block missing its issue line as issue unknown, keeping the session", () => {
    const content = "Body.\n\n## Links\n\n- Session: `sess-uuid-2` (unmirrored)";

    const parsed = splitLinksSection(content);
    expect(parsed.body).toBe("Body.");
    expect(parsed.links?.session).toEqual({ kind: "unmirrored", sessionId: "sess-uuid-2" });
    expect(parsed.links?.issue).toEqual({ kind: "unknown" });
  });
});

describe("resolveRelatedMemories", () => {
  it("resolves explicit related memories and drops unresolved or self references", () => {
    const store = [
      mem("conventions/git", { type: "pattern", content: "Git conventions" }),
      mem("fact/self", { type: "fact", content: "Self memory" }),
      mem("untyped/note", { type: null, content: "Store only" }),
    ];

    const result = resolveRelatedMemories({
      key: "fact/self",
      isTyped: true,
      explicit: ["conventions/git", "fact/self", "missing/one", "untyped/note"],
      allMemories: store,
      searchHits: [],
    });

    expect(result.resolved).toEqual([
      {
        key: "conventions/git",
        title: "Git conventions",
        fileName: "pattern_git.md",
        markdown: "[Git conventions](pattern_git.md)",
      },
    ]);
    expect(result.unresolved).toEqual(["missing/one", "untyped/note"]);
  });

  it("suggests related memories from searchHits, excluding self, out-of-date, low-similarity, and duplicates", () => {
    const a = mem("fact/alpha", { type: "fact", content: "Alpha [v1]" });
    const b = mem("pattern/beta", { type: "pattern", content: "Beta rule" });
    const stale = mem("fact/old", { type: "fact", content: "Old fact", status: "stale" });
    const lowSim = mem("fact/far", { type: "fact", content: "Unrelated" });
    const self = mem("fact/self", { type: "fact", content: "Self" });
    const store = [a, b, stale, lowSim, self];

    const hits: SearchResult[] = [
      { ...self, similarity: 0.99 },
      { ...a, similarity: 0.85 },
      { ...stale, similarity: 0.9 },
      { ...lowSim, similarity: 0.3 },
      { ...b }, // FTS hit (no similarity field)
    ];

    const result = resolveRelatedMemories({
      key: "fact/self",
      isTyped: true,
      explicit: ["pattern/beta"],
      allMemories: store,
      searchHits: hits,
    });

    expect(result.resolved.map((r) => r.key)).toEqual(["pattern/beta", "fact/alpha"]);
    expect(result.resolved[1].markdown).toBe("[Alpha (v1)](fact_alpha.md)");
    expect(markdownFileRefs(result.resolved[1].markdown).map((ref) => ref.target)).toEqual(["fact_alpha"]);
  });

  it("produces vault-safe links when a target title contains a markdown link cut by the 80-char slice (memory-mcp#218)", () => {
    const target = mem("pattern_skill_bypass_deploy_todo_issues", {
      type: "pattern",
      content:
        "2026-08-09 usage audit ([methodology_skill_usage_audit_pattern](methodology_skill_usage_audit_pattern.md)) found:\n\nBody.",
    });
    const result = resolveRelatedMemories({
      key: "fact/caller",
      isTyped: true,
      explicit: ["pattern_skill_bypass_deploy_todo_issues"],
      allMemories: [target],
      searchHits: [],
    });

    expect(result.resolved).toHaveLength(1);
    const md = result.resolved[0].markdown;
    expect(md).toBe(
      "[2026-08-09 usage audit (methodology_skill_usage_audit_pattern) found:](pattern_skill_bypass_deploy_todo_issues.md)"
    );
    expect(markdownFileRefs(`- Related: ${md}`).map((ref) => ref.target)).toEqual([
      "pattern_skill_bypass_deploy_todo_issues",
    ]);
    expect(wikilinkRefs(`- Related: ${md}`)).toEqual([]);
  });

  it("strips backticks and brackets from related labels so truncated code spans or wikilinks never break sibling links (memory-mcp#218)", () => {
    const withBacktick = mem("fact/backtick-cut", {
      type: "fact",
      content:
        "CONTEXT's `Reachability Lint` workflow fails on any `[[wikilink]]` in `02.MEMORY/long-folder-name.md`",
    });
    const sibling = mem("fact/sibling", {
      type: "fact",
      content: "Plain sibling title",
    });
    const result = resolveRelatedMemories({
      key: "fact/caller",
      isTyped: true,
      explicit: ["fact/backtick-cut", "fact/sibling"],
      allMemories: [withBacktick, sibling],
      searchHits: [],
    });

    const line = `- Related: ${result.resolved.map((r) => r.markdown).join(", ")}`;
    expect(line).not.toContain("`");
    expect(markdownFileRefs(line).map((ref) => ref.target)).toEqual(["fact_backtick_cut", "fact_sibling"]);
    expect(wikilinkRefs(line)).toEqual([]);
  });
});

describe("fitLinksSection (5 KB cap)", () => {
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

  it("trims optional related links so links do not push a fitting memory over 5120 bytes", () => {
    const reservedBytes = 200;
    const body = "a".repeat(4600);
    const related = Array.from({ length: 6 }, (_, i) => ({
      key: `fact/item-${i}`,
      title: `Related memory title number ${i} with extra text`,
      fileName: `fact_item_${i}.md`,
      markdown: `[Related memory title number ${i} with extra text](fact_item_${i}.md)`,
    }));

    const fitted = fitLinksSection({
      body,
      related,
      sessionLine: formatSessionLine({ kind: "unknown" }),
      issueLine: formatIssueLine({ kind: "unknown" }),
      maxBytes: 5120,
      reservedBytes,
    });

    expect(reservedBytes + bytes(`${fitted.content}\n`)).toBeLessThanOrEqual(5120);
    expect(fitted.trimmedRelatedCount).toBeGreaterThan(0);
    expect(fitted.includedRelated.length).toBeLessThan(related.length);
    expect(fitted.content).toContain("- Session: unknown");
    expect(fitted.content).toContain("- Issue/PR: unknown");
  });

  it("drops the '- Related: none' line when even that would tip a tight body over 5120 bytes", () => {
    const reservedBytes = 200;
    const sessionLine = formatSessionLine({ kind: "unknown" });
    const issueLine = formatIssueLine({ kind: "unknown" });
    const minimalBlock = `\n\n## Links\n\n${sessionLine}\n${issueLine}`;
    const body = "b".repeat(5120 - reservedBytes - bytes(minimalBlock) - 1);

    const fitted = fitLinksSection({
      body,
      related: [],
      sessionLine,
      issueLine,
      maxBytes: 5120,
      reservedBytes,
    });

    expect(reservedBytes + bytes(`${fitted.content}\n`)).toBeLessThanOrEqual(5120);
    expect(fitted.content).not.toContain("- Related:");
    expect(fitted.content).toContain("- Session: unknown");
    expect(fitted.content).toContain("- Issue/PR: unknown");
  });
});

describe("extractPendingLinks & replacePendingLinks", () => {
  it("extracts pending GitHub URL and unmirrored session id, then swaps them for vault pages", () => {
    const content = [
      "Memory text.",
      "",
      "## Links",
      "",
      "- Related: none",
      "- Session: `sess-42` (unmirrored)",
      "- Issue/PR: [deanjstone/agent-memory#119](https://github.com/deanjstone/agent-memory/issues/119)",
    ].join("\n");

    const pending = extractPendingLinks(content);
    expect(pending.sessionId).toBe("sess-42");
    expect(pending.issue?.url).toBe("https://github.com/deanjstone/agent-memory/issues/119");

    const upgraded = replacePendingLinks(content, {
      sessionPage: "../SESSIONS/2026-12-08-sess-42.md",
      issuePage: "../ISSUES/agent-memory-119.md",
    });

    expect(upgraded).toContain("- Session: [2026-12-08-sess-42](../SESSIONS/2026-12-08-sess-42.md)");
    expect(upgraded).toContain("- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/agent-memory-119.md)");
    expect(extractPendingLinks(upgraded)).toEqual({});
  });
});
