import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { scanKnownPosts } from "../../src/ingest/dedupe";

async function vault(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "x-dedupe-"));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

describe("scanKnownPosts", () => {
  it("knows a post by post_id in SOURCES/ and 00.INBOX/", async () => {
    const root = await vault({
      "SOURCES/x_a_1.md": '---\ntype: source\npost_id: "111"\n---\nbody',
      "00.INBOX/x_b_2.md": '---\ntype: source\npost_id: "222"\n---\nbody',
    });
    const known = await scanKnownPosts(root);

    expect(known.has({ postId: "111", url: "" })).toBe(true);
    expect(known.has({ postId: "222", url: "" })).toBe(true);
    expect(known.has({ postId: "333", url: "" })).toBe(false);
  });

  it("falls back to the source URL for old clips with no post_id", async () => {
    const root = await vault({
      "SOURCES/Thread by @ExampleUser.md":
        '---\ntype: source\nsource: "https://x.com/ExampleUser/status/9100000000000000001"\n---\nbody',
    });
    const known = await scanKnownPosts(root);

    expect(known.has({ postId: "9100000000000000001", url: "https://x.com/ExampleUser/status/9100000000000000001" })).toBe(true);
  });

  it("matches the same post across x.com, twitter.com, www and query strings", async () => {
    const root = await vault({
      "SOURCES/old.md": "---\ntype: source\nsource: https://twitter.com/someone/status/999?s=20\n---\n",
    });
    const known = await scanKnownPosts(root);

    expect(known.has({ postId: "999", url: "https://www.x.com/someone/status/999" })).toBe(true);
  });

  it("reads the resource: key of older clips too", async () => {
    const root = await vault({
      "SOURCES/old.md": "---\ntype: source\nresource: https://x.com/a/status/55\n---\n",
    });

    expect((await scanKnownPosts(root)).has({ postId: "55", url: "" })).toBe(true);
  });

  it("ignores subfolders, non-markdown files and files with no frontmatter", async () => {
    const root = await vault({
      "SOURCES/attachments/pic.png": "not markdown",
      "SOURCES/plain.md": "no frontmatter at all https://x.com/a/status/77",
    });

    expect((await scanKnownPosts(root)).has({ postId: "77", url: "" })).toBe(false);
  });

  it("copes with a vault that has no inbox yet", async () => {
    const root = await vault({ "SOURCES/a.md": "---\ntype: source\n---\n" });

    await expect(scanKnownPosts(root)).resolves.toBeDefined();
  });

  it("also reads INBOX/ when the vault uses the short name", async () => {
    const root = await vault({ "INBOX/x_a_9.md": '---\npost_id: "9"\n---\n' });

    expect((await scanKnownPosts(root)).has({ postId: "9", url: "" })).toBe(true);
  });

  it("remembers what it is told about, so one batch cannot write a post twice", async () => {
    const known = await scanKnownPosts(await vault({}));
    known.add({ postId: "5", url: "https://x.com/a/status/5" });

    expect(known.has({ postId: "5", url: "" })).toBe(true);
  });
});
