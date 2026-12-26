import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { BODY_BUDGET_BYTES, parseBody } from "../../src/distil/compose";
import type { Decision, Judge } from "../../src/distil/judge";
import { planDistil } from "../../src/distil/plan";

function sourceNote(handle: string, id: string, date: string, text: string): string {
  return `---
type: source
source: "https://x.com/${handle}/status/${id}"
published: ${date}T01:00:00Z
tags:
  - clippings
  - twitter
post_id: "${id}"
handle: ${handle}
platform: x
---

${text}
`;
}

async function vault(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "x-plan-"));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

const newSubject = (slug: string, gist = "what it said"): Decision => ({
  action: "new",
  slug,
  title: slug,
  description: `About ${slug}.`,
  summary: `Summary of ${slug}.`,
  gist,
  topics: ["ai-reference"],
});

const updateSubject = (slug: string, summary = "Updated summary."): Decision => ({
  action: "update",
  slug,
  summary,
  gist: "a later post",
});

const existing = (slug: string, links: string[]): string =>
  `---\nname: reference_x_${slug}\ndescription: "About ${slug}."\ntype: reference\ntopics:\n  - ai-reference\n---\n\n# ${slug}\n\nOld summary.\n\n## Posts\n\n${links.map((l) => `- [[${l}]] — old`).join("\n")}\n`;

const fixed = (decision: Decision): Judge => async () => decision;

describe("planDistil", () => {
  it("creates a subject memory for a post nothing links to, with its SOURCES link", async () => {
    const root = await vault({ "SOURCES/x_example_handle_111.md": sourceNote("example_handle", "111", "2026-10-30", "Example tips") });
    const plan = await planDistil({ vault: root, judge: fixed(newSubject("example-topic")) });

    expect(plan.writes).toHaveLength(1);
    const [write] = plan.writes;
    expect(write).toMatchObject({
      key: "x-example-topic",
      create: true,
      topics: ["ai-reference"],
      description: "About example-topic.",
      links: ["SOURCES/x_example_handle_111"],
    });
    expect(parseBody(write.content).entries.map(({ link, gist }) => ({ link, gist }))).toEqual([
      { link: "SOURCES/x_example_handle_111", gist: "@example_handle, 2026-10-30: what it said" },
    ]);
  });

  it("updates a known subject in place: new summary, existing links kept, the new link added", async () => {
    const root = await vault({
      "MEMORY/reference_x_example-topic.md": existing("example-topic", ["SOURCES/x_old_1"]),
      "SOURCES/x_example_handle_111.md": sourceNote("example_handle", "111", "2026-10-30", "More example tips"),
    });
    const plan = await planDistil({ vault: root, judge: fixed(updateSubject("example-topic")) });

    const [write] = plan.writes;
    expect(write.create).toBe(false);
    expect(write.reason).toContain("SOURCES/x_example_handle_111");
    const body = parseBody(write.content);
    expect(body.summary).toBe("Updated summary.");
    expect(body.entries.map((e) => e.link)).toEqual(["SOURCES/x_old_1", "SOURCES/x_example_handle_111"]);
    expect(write.topics).toEqual(["ai-reference"]);
  });

  it("skips posts a memory already links, so a re-run does nothing", async () => {
    const root = await vault({
      "MEMORY/reference_x_example-topic.md": existing("example-topic", ["SOURCES/x_example_handle_111"]),
      "SOURCES/x_example_handle_111.md": sourceNote("example_handle", "111", "2026-10-30", "Example tips"),
    });
    const plan = await planDistil({ vault: root, judge: async () => { throw new Error("must not be asked"); } });
    expect(plan.writes).toEqual([]);
    expect(plan.pending).toBe(0);
  });

  it("treats a link from any memory as done, not only from X subjects", async () => {
    const root = await vault({
      "MEMORY/fact_other.md": "---\nname: fact_other\ntype: fact\n---\nSee [[SOURCES/x_example_handle_111]].\n",
      "SOURCES/x_example_handle_111.md": sourceNote("example_handle", "111", "2026-10-30", "Example tips"),
    });
    const plan = await planDistil({ vault: root, judge: async () => { throw new Error("must not be asked"); } });
    expect(plan.writes).toEqual([]);
  });

  it("merges two posts on one new subject into a single create", async () => {
    const root = await vault({
      "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first"),
      "SOURCES/x_b_2.md": sourceNote("b", "2", "2026-10-02", "second"),
    });
    const decisions = [newSubject("hooks"), updateSubject("hooks", "Both posts.")];
    const plan = await planDistil({ vault: root, judge: async () => decisions.shift() as Decision });

    expect(plan.writes).toHaveLength(1);
    expect(plan.writes[0].create).toBe(true);
    expect(parseBody(plan.writes[0].content).entries.map((e) => e.link)).toEqual(["SOURCES/x_a_1", "SOURCES/x_b_2"]);
    expect(plan.writes[0].links).toEqual(["SOURCES/x_a_1", "SOURCES/x_b_2"]);
  });

  it("treats 'new' naming an existing subject as an update, never a second page", async () => {
    const root = await vault({
      "MEMORY/reference_x_hooks.md": existing("hooks", ["SOURCES/x_old_1"]),
      "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first"),
    });
    const plan = await planDistil({ vault: root, judge: fixed(newSubject("hooks")) });
    expect(plan.writes[0].create).toBe(false);
    expect(parseBody(plan.writes[0].content).entries).toHaveLength(2);
  });

  it("records a failure and writes nothing when the judge errors or names a missing subject", async () => {
    const root = await vault({ "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first") });
    const plan = await planDistil({ vault: root, judge: async () => { throw new Error("claude exited 1"); } });
    expect(plan.writes).toEqual([]);
    expect(plan.failures).toEqual([{ link: "SOURCES/x_a_1", reason: "claude exited 1" }]);
  });

  it("judges at most `max` posts, oldest first, and counts the rest as pending", async () => {
    const root = await vault({
      "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first"),
      "SOURCES/x_b_2.md": sourceNote("b", "2", "2026-10-02", "second"),
      "SOURCES/x_c_3.md": sourceNote("c", "3", "2026-10-03", "third"),
    });
    const asked: string[] = [];
    const plan = await planDistil({
      vault: root,
      max: 2,
      judge: async (source) => {
        asked.push(source.postId);
        return newSubject(`s${source.postId}`);
      },
    });
    expect(asked).toEqual(["1", "2"]);
    expect(plan.pending).toBe(1);
  });

  it("keeps the page under the cap by shortening older gists as links accumulate", async () => {
    const links = Array.from({ length: 40 }, (_, n) => `SOURCES/x_old_${1000 + n}`);
    const root = await vault({
      "MEMORY/reference_x_hooks.md": existing("hooks", links),
      "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first"),
    });
    const plan = await planDistil({
      vault: root,
      judge: fixed({ ...updateSubject("hooks"), gist: "g".repeat(140) }),
    });
    const [write] = plan.writes;
    expect(Buffer.byteLength(write.content)).toBeLessThanOrEqual(BODY_BUDGET_BYTES);
    expect(parseBody(write.content).entries).toHaveLength(41);
  });

  it("starts a continuation page when a subject's links alone no longer fit", async () => {
    const links = Array.from({ length: 140 }, (_, n) => `SOURCES/x_old_${100000 + n}`);
    const root = await vault({
      "MEMORY/reference_x_hooks.md": existing("hooks", links),
      "SOURCES/x_a_1.md": sourceNote("a", "1", "2026-10-01", "first"),
    });
    const plan = await planDistil({ vault: root, judge: fixed(updateSubject("hooks")) });

    expect(plan.writes.map((w) => w.key)).toEqual(["x-hooks-2"]);
    expect(plan.writes[0].create).toBe(true);
    expect(parseBody(plan.writes[0].content).entries.map((e) => e.link)).toEqual(["SOURCES/x_a_1"]);
    expect(plan.writes[0].description).toContain("Continues");
  });
});

describe("planDistil with markdown links (argus#1128)", () => {
  it("writes markdown source links, and a re-plan over what it wrote finds the post done", async () => {
    const files = { "SOURCES/x_example_handle_111.md": sourceNote("example_handle", "111", "2026-10-30", "Example tips") };
    const plan = await planDistil({ vault: await vault(files), judge: fixed(newSubject("example-topic")), linkStyle: "markdown" });
    const [write] = plan.writes;

    expect(write.content).toContain("](../SOURCES/x_example_handle_111.md) — @example_handle, 2026-10-30: what it said");
    expect(write.content).not.toContain("[[");
    expect(write.links).toEqual(["SOURCES/x_example_handle_111"]);

    const again = await planDistil({
      vault: await vault({ ...files, "MEMORY/reference_x_example-topic.md": `---\nname: reference_x_example-topic\ndescription: "d"\ntype: reference\ntopics:\n  - ai-reference\n---\n\n${write.content}` }),
      judge: fixed(newSubject("other")),
      linkStyle: "markdown",
    });
    expect(again.writes).toEqual([]);
  });

  it("percent-encodes a file name a markdown link cannot carry literally, and a re-plan finds the post done", async () => {
    const files = { "SOURCES/x_a (1)_5.md": sourceNote("a", "5", "2026-10-30", "t") };
    const plan = await planDistil({ vault: await vault(files), judge: fixed(newSubject("s")), linkStyle: "markdown" });

    expect(plan.failures).toEqual([]);
    const [write] = plan.writes;
    expect(write.content).toContain("](../SOURCES/x_a%20%281%29_5.md)");
    expect(write.links).toEqual(["SOURCES/x_a (1)_5"]);

    const again = await planDistil({
      vault: await vault({
        ...files,
        "MEMORY/reference_x_s.md": `---\nname: reference_x_s\ndescription: "d"\ntype: reference\ntopics:\n  - ai-reference\n---\n\n${write.content}`,
      }),
      judge: fixed(newSubject("other")),
      linkStyle: "markdown",
    });
    expect(again.writes).toEqual([]);
  });
});
