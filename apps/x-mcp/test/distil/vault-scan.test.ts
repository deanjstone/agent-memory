import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { linkedSourceTargets, scanSubjects, scanXSources } from "../../src/distil/vault-scan";

async function vault(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "x-distil-"));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

const ingested = `---
type: source
title: "Post by @example_handle: Example tips"
source: "https://x.com/example_handle/status/111"
author:
  - "@example_handle"
published: 2026-10-30T01:02:03Z
tags:
  - clippings
  - twitter
post_id: "111"
handle: example_handle
platform: x
---

**Rob** @example_handle · [2026-10-30](https://x.com/example_handle/status/111)

Example Topic describes for you.

![[SOURCES/attachments/x_example_handle_111_1.png]]
`;

const oldClip = `---
type: source
resource: https://x.com/clip_user/status/9100000000000000006
timestamp: 2026-08-31T07:31:42Z
title: "@reply_user yes the sample tool is my main one now"
source: "https://x.com/clip_user/status/9100000000000000006"
author: "Clip User"
platform: "X (Twitter)"
handle: "@clip_user"
tags:
  - "clippings"
  - "twitter"
---

That sample tool is my main one now.
`;

const article = `---
type: source
title: "An article"
source: "https://example.com/a"
tags:
  - clippings
---

Not an X post.
`;

describe("scanXSources", () => {
  it("reads the defined X shape and strips media embeds from the text", async () => {
    const root = await vault({ "SOURCES/x_example_handle_111.md": ingested });
    const [source] = await scanXSources(root);

    expect(source).toMatchObject({
      link: "SOURCES/x_example_handle_111",
      postId: "111",
      handle: "example_handle",
      published: "2026-10-30",
      url: "https://x.com/example_handle/status/111",
    });
    expect(source.text).toContain("Example Topic describes for you.");
    expect(source.text).not.toContain("![[");
  });

  it("reads an old Web Clipper clip with no post_id, keeping its name as the link", async () => {
    const root = await vault({ "SOURCES/@reply_user yes the sample tool is my main one now.md": oldClip });
    const [source] = await scanXSources(root);

    expect(source.link).toBe("SOURCES/@reply_user yes the sample tool is my main one now");
    expect(source.postId).toBe("9100000000000000006");
    expect(source.handle).toBe("clip_user");
    expect(source.published).toBe("2026-08-31");
  });

  it("ignores non-X sources and anything under attachments", async () => {
    const root = await vault({
      "SOURCES/article.md": article,
      "SOURCES/attachments/note.md": ingested,
      "SOURCES/x_example_handle_111.md": ingested,
    });
    expect((await scanXSources(root)).map((s) => s.link)).toEqual(["SOURCES/x_example_handle_111"]);
  });

  it("returns oldest first, and nothing when SOURCES/ is missing", async () => {
    const later = ingested.replace("2026-10-30", "2026-10-31").replace(/111/g, "222");
    const root = await vault({ "SOURCES/x_example_handle_222.md": later, "SOURCES/x_example_handle_111.md": ingested });
    expect((await scanXSources(root)).map((s) => s.postId)).toEqual(["111", "222"]);
    expect(await scanXSources(await vault({}))).toEqual([]);
  });
});

const subjectPage = `---
name: reference_x_example-topic
description: "Example Topic: automatic description."
type: reference
topics:
  - ai-reference
---

# Example Topic

Describes components at build time.

## Posts

- [[SOURCES/x_example_handle_111]] — @example_handle, 2026-10-30: example describes for you
- [[SOURCES/x_other_333]]
`;

describe("scanSubjects and linkedSourceTargets", () => {
  it("parses a reference_x_ page into title, summary and entries", async () => {
    const root = await vault({ "MEMORY/reference_x_example-topic.md": subjectPage });
    const [subject] = await scanSubjects(root);

    expect(subject).toMatchObject({
      slug: "example-topic",
      title: "Example Topic",
      description: "Example Topic: automatic description.",
      topics: ["ai-reference"],
      summary: "Describes components at build time.",
    });
    expect(subject.entries).toEqual([
      { link: "SOURCES/x_example_handle_111", gist: "@example_handle, 2026-10-30: example describes for you" },
      { link: "SOURCES/x_other_333", gist: "" },
    ]);
  });

  it("finds a source linked by a markdown link, with or without the ../ and an anchor", async () => {
    const root = await vault({
      "MEMORY/reference_x_md.md":
        "---\nname: reference_x_md\n---\n\n# T\n\nS\n\n## Posts\n\n- [P](../SOURCES/x_a_1.md) — g\n- [Q](SOURCES/x_b_2.md#h)\n",
      "MEMORY/fact_other.md":
        "---\nname: fact_other\n---\n[web](https://x.com/SOURCES/x_web_9.md) ![pic](../SOURCES/attachments/p.png) [att](../SOURCES/attachments/q.md)\n",
    });
    expect(await linkedSourceTargets(root)).toEqual(new Set(["SOURCES/x_a_1", "SOURCES/x_b_2"]));
  });

  it("finds a source linked by a percent-encoded markdown path", async () => {
    const root = await vault({
      "MEMORY/reference_x_encoded.md":
        "---\nname: reference_x_encoded\n---\n\n# Encoded\n\nS\n\n## Posts\n\n- [Clip](../SOURCES/Some%20Clip%20%281%29%20%231.md) — g\n",
    });
    expect(await linkedSourceTargets(root)).toEqual(new Set(["SOURCES/Some Clip (1) #1"]));
    const [subject] = await scanSubjects(root);
    expect(subject.entries.map((entry) => entry.link)).toEqual(["SOURCES/Some Clip (1) #1"]);
  });

  it("reads a half-converted subject page: wikilink and markdown entries both count as links", async () => {
    const root = await vault({
      "MEMORY/reference_x_mixed.md":
        "---\nname: reference_x_mixed\ntopics:\n  - ai-reference\n---\n\n# Mixed\n\nS\n\n## Posts\n\n- [[SOURCES/x_a_1]] — @a: old form\n- [B](../SOURCES/x_b_2.md) — new form\n",
    });
    const [subject] = await scanSubjects(root);

    expect(subject.entries.map((entry) => entry.link)).toEqual(["SOURCES/x_a_1", "SOURCES/x_b_2"]);
    expect(await linkedSourceTargets(root)).toEqual(new Set(["SOURCES/x_a_1", "SOURCES/x_b_2"]));
  });

  it("ignores memories that are not X subjects", async () => {
    const root = await vault({ "MEMORY/reference_acontext.md": subjectPage });
    expect(await scanSubjects(root)).toEqual([]);
  });

  it("collects every SOURCES link from any memory", async () => {
    const root = await vault({
      "MEMORY/reference_x_example-topic.md": subjectPage,
      "MEMORY/fact_other.md": "---\nname: fact_other\n---\nSee [[SOURCES/Some Clip|a clip]] and ![[SOURCES/attachments/p.png]].\n",
    });
    const linked = await linkedSourceTargets(root);
    expect(linked).toEqual(new Set(["SOURCES/x_example_handle_111", "SOURCES/x_other_333", "SOURCES/Some Clip"]));
  });
});
