import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { planIngest, type IngestDeps } from "../../src/ingest/plan";
import { post } from "./fixtures";

const NOW = new Date("2026-11-01T08:00:00.000Z");
const IMAGE = "https://pbs.twimg.com/media/abc?format=jpg&name=large";

async function emptyVault(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "x-plan-"));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

function deps(overrides: Partial<IngestDeps> = {}): IngestDeps {
  return {
    scrapeThread: vi.fn(async () => ({ thread: [] })),
    defuddle: vi.fn(async () => null),
    resolveLink: vi.fn(async (url: string) => url),
    download: vi.fn(async () => new Uint8Array([9, 9])),
    now: () => NOW,
    ...overrides,
  };
}

describe("planIngest", () => {
  it("writes one markdown file per new post into 00.INBOX", async () => {
    const plan = await planIngest([post()], await emptyVault(), deps());

    expect(plan.files.map((f) => f.path)).toEqual(["00.INBOX/x_exampleuser_9100000000000000001.md"]);
    expect(plan.written).toEqual([{ postId: "9100000000000000001", handle: "ExampleUser", path: "00.INBOX/x_exampleuser_9100000000000000001.md" }]);
  });

  it("skips a post already in SOURCES/ or the inbox before doing any network work", async () => {
    const vault = await emptyVault({ "SOURCES/x_old.md": '---\ntype: source\npost_id: "9100000000000000001"\n---\n' });
    const d = deps();
    const plan = await planIngest([post({ media: [{ type: "image", url: IMAGE }] })], vault, d);

    expect(plan.files).toEqual([]);
    expect(plan.skipped).toEqual([{ postId: "9100000000000000001", reason: "already in the vault" }]);
    expect(d.scrapeThread).not.toHaveBeenCalled();
    expect(d.download).not.toHaveBeenCalled();
    expect(d.defuddle).not.toHaveBeenCalled();
  });

  it("skips a duplicate within the batch", async () => {
    const plan = await planIngest([post(), post()], await emptyVault(), deps());

    expect(plan.files).toHaveLength(1);
    expect(plan.skipped).toHaveLength(1);
  });

  it("puts images in SOURCES/attachments, never the inbox, and embeds them", async () => {
    const plan = await planIngest([post({ media: [{ type: "image", url: IMAGE }] })], await emptyVault(), deps());
    const image = plan.files.find((f) => f.path.startsWith("SOURCES/attachments/"));
    const note = plan.files.find((f) => f.path.startsWith("00.INBOX/"));

    expect(image?.path).toBe("SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg");
    expect(image?.data).toEqual(new Uint8Array([9, 9]));
    expect(plan.files.filter((f) => f.path.startsWith("00.INBOX/") && !f.path.endsWith(".md"))).toEqual([]);
    expect(String(note?.data)).toContain("![x_exampleuser_9100000000000000001_1.jpg](attachments/x_exampleuser_9100000000000000001_1.jpg)");
  });

  it("does not download an attachment that is already in the vault", async () => {
    const vault = await emptyVault({ "SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg": "old" });
    const d = deps();
    const plan = await planIngest([post({ media: [{ type: "image", url: IMAGE }] })], vault, d);

    expect(d.download).not.toHaveBeenCalled();
    expect(plan.files.map((f) => f.path)).toEqual(["00.INBOX/x_exampleuser_9100000000000000001.md"]);
    expect(String(plan.files[0].data)).toContain("](attachments/x_exampleuser_9100000000000000001_1.jpg)");
  });

  it("keeps the post and warns when an image cannot be fetched", async () => {
    const d = deps({ download: vi.fn(async () => { throw new Error("404"); }) });
    const plan = await planIngest([post({ media: [{ type: "image", url: IMAGE }] })], await emptyVault(), d);

    expect(plan.files.map((f) => f.path)).toEqual(["00.INBOX/x_exampleuser_9100000000000000001.md"]);
    expect(String(plan.files[0].data)).toContain(`[image](${IMAGE})`);
    expect(plan.warnings.join("\n")).toMatch(/image.*404/);
  });

  it("does not download in a dry run but still plans the same files", async () => {
    const d = deps();
    const plan = await planIngest([post({ media: [{ type: "image", url: IMAGE }] })], await emptyVault(), d, { dryRun: true });

    expect(d.download).not.toHaveBeenCalled();
    expect(plan.files.map((f) => f.path)).toContain("SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg");
    expect(String(plan.files.find((f) => f.path.startsWith("00.INBOX/"))?.data)).toContain("](attachments/x_exampleuser_9100000000000000001_1.jpg)");
  });

  it("appends the author's thread", async () => {
    const d = deps({ scrapeThread: vi.fn(async () => ({ thread: [post({ postId: "9100000000000000002", content: "part two" })] })) });
    const plan = await planIngest([post()], await emptyVault(), d);

    expect(String(plan.files[0].data)).toContain("part two");
  });

  it("takes the full text from the permalink when the bookmark list showed it cut off", async () => {
    const cut = post({ content: "start of a long post," });
    const full = post({ content: "start of a long post, and the rest of it", media: [{ type: "image", url: IMAGE }] });
    const d = deps({ scrapeThread: vi.fn(async () => ({ focal: full, thread: [] })) });
    const plan = await planIngest([cut], await emptyVault(), d);
    const note = String(plan.files.find((f) => f.path.startsWith("00.INBOX/"))?.data);

    expect(note).toContain("and the rest of it");
    expect(note).toContain("](attachments/x_exampleuser_9100000000000000001_1.jpg)");
  });

  it("keeps the bookmark's own text when the permalink shows less", async () => {
    const d = deps({ scrapeThread: vi.fn(async () => ({ focal: post({ content: "short" }), thread: [] })) });
    const plan = await planIngest([post({ content: "the longer original text" })], await emptyVault(), d);

    expect(String(plan.files[0].data)).toContain("the longer original text");
  });

  it("still writes the post when the thread cannot be read", async () => {
    const d = deps({ scrapeThread: vi.fn(async () => { throw new Error("timeout"); }) });
    const plan = await planIngest([post()], await emptyVault(), d);

    expect(plan.files).toHaveLength(1);
    expect(plan.warnings.join("\n")).toMatch(/thread.*timeout/);
  });

  it("expands the linked article when the post is thin", async () => {
    const d = deps({ defuddle: vi.fn(async () => "# Article\n\nFull text.") });
    const thin = post({ content: "Worth a read", links: ["https://t.co/abc"] });
    const plan = await planIngest([thin], await emptyVault(), d);

    expect(d.defuddle).toHaveBeenCalledWith("https://t.co/abc");
    expect(String(plan.files[0].data)).toContain("## Linked article (https://t.co/abc)");
  });

  it("leaves the link alone when the post is not thin", async () => {
    const d = deps();
    await planIngest([post({ content: "word ".repeat(60), links: ["https://t.co/abc"] })], await emptyVault(), d);

    expect(d.defuddle).not.toHaveBeenCalled();
  });

  it("expands t.co links and lists them in the note's links and ## Links", async () => {
    const d = deps({ resolveLink: vi.fn(async (url: string) => (url === "https://t.co/abc" ? "https://tools.example.com/" : url)) });
    const plan = await planIngest([post({ content: "word ".repeat(60), links: ["https://t.co/abc"] })], await emptyVault(), d);
    const note = String(plan.files[0].data);

    expect(note).toContain('links:\n  - "https://tools.example.com/"');
    expect(note).toContain("## Links\n\n- https://tools.example.com/");
    expect(note).not.toContain("t.co");
  });

  it("fetches the real article behind a thin post's t.co link, not the redirect", async () => {
    const d = deps({
      resolveLink: vi.fn(async () => "https://example.com/article"),
      defuddle: vi.fn(async () => "# Article\n\nFull text."),
    });
    const plan = await planIngest([post({ content: "Worth a read", links: ["https://t.co/abc"] })], await emptyVault(), d);

    expect(d.defuddle).toHaveBeenCalledWith("https://example.com/article");
    expect(String(plan.files[0].data)).toContain("## Linked article (https://example.com/article)");
  });

  it("includes links from the author's real thread and not from posts left out of it", async () => {
    const focalPost = post({ postId: "100", links: [] });
    const scraped = [
      focalPost,
      post({ postId: "101", content: "part two", links: ["https://github.com/a/b"] }),
      post({ postId: "102", author: { userId: "o", username: "other", displayName: "O" }, links: ["https://spam.example/"] }),
      post({ postId: "103", content: "Go for it! https://tools.example.com", links: ["https://tools.example.com/"] }),
    ];
    const { selectThread } = await import("../../src/ingest/thread");
    const d = deps({ scrapeThread: vi.fn(async () => ({ focal: focalPost, thread: selectThread(focalPost, scraped) })) });
    const plan = await planIngest([focalPost], await emptyVault(), d);
    const note = String(plan.files[0].data);

    expect(note).toContain("## Links\n\n- https://github.com/a/b");
    expect(note).not.toContain("tools.example.com");
    expect(note).not.toContain("Go for it");
    expect(note).not.toContain("spam.example");
  });

  it("keeps the t.co URL and still writes the note when a link cannot be resolved", async () => {
    const d = deps({ resolveLink: vi.fn(async () => { throw new Error("dns"); }) });
    const plan = await planIngest([post({ links: ["https://t.co/abc"] })], await emptyVault(), d);

    expect(String(plan.files[0].data)).toContain("- https://t.co/abc");
    expect(plan.warnings.join("\n")).toMatch(/link.*not expanded.*dns/);
  });

  it("skips a post with no usable id or handle", async () => {
    const plan = await planIngest([post({ postId: "" })], await emptyVault(), deps());

    expect(plan.files).toEqual([]);
    expect(plan.skipped[0].reason).toMatch(/no post id or handle/);
  });
});
