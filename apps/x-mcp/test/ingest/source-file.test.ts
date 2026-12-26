import { describe, expect, it } from "vitest";

import { buildSourceFile, sourceFileName } from "../../src/ingest/source-file";
import { post } from "./fixtures";

const NOW = new Date("2026-11-01T08:00:00.000Z");

describe("sourceFileName", () => {
  it("is x_<handle>_<post_id>.md with the handle lowercased", () => {
    expect(sourceFileName("ExampleUser", "9100000000000000001")).toBe("x_exampleuser_9100000000000000001.md");
  });

  it("cannot be steered out of the folder by a hostile handle", () => {
    expect(sourceFileName("../../etc/x", "1")).toBe("x_______etc_x_1.md");
  });
});

describe("buildSourceFile", () => {
  const build = (overrides = {}) =>
    buildSourceFile({ post: post(), thread: [], linked: [], links: [], attachments: new Map(), ingestedAt: NOW, ...overrides });

  it("opens with the Web Clipper base fields plus post_id, handle, platform and metrics", () => {
    const { content, fileName } = build();
    const front = content.split("\n---\n")[0];

    expect(fileName).toBe("x_exampleuser_9100000000000000001.md");
    expect(front).toContain("type: source");
    expect(front).toContain('source: "https://x.com/ExampleUser/status/9100000000000000001"');
    expect(front).toContain('author:\n  - "@ExampleUser"');
    expect(front).toContain("published: 2026-04-19T04:32:00+10:00");
    expect(front).toContain("created: 2026-11-01");
    expect(front).toContain("tags:\n  - clippings\n  - twitter");
    expect(front).toContain('post_id: "9100000000000000001"');
    expect(front).toContain("handle: ExampleUser");
    expect(front).toContain("platform: x");
    expect(front).toContain("metrics:\n  likes: 120\n  reposts: 14\n  quotes: 2\n  replies: 5\n  views: 9000");
  });

  it("never writes a bookmark count: the page cannot show one, and a false 0 is worse than none", () => {
    expect(build().content).not.toMatch(/bookmarks/);
    expect(build({ post: post({ metrics: { ...post().metrics, bookmarksCount: 0 } }) }).content).not.toMatch(/bookmarks/);
  });

  it("writes published and the header date in Sydney time, with the offset for the day (daylight saving)", () => {
    const utc = new Date("2026-11-01T02:26:18.000Z");
    const { content } = build({ post: post({ timestamp: utc, content: "hello" }) });

    expect(content).toContain("published: 2026-11-01T13:26:18+11:00");
    expect(content).toContain("· [2026-11-01](");
  });

  it("moves the header date to Sydney's calendar day, not UTC's", () => {
    const { content } = build({ post: post({ timestamp: new Date("2026-06-30T15:00:00.000Z") }) });

    expect(content).toContain("published: 2026-07-01T01:00:00+10:00");
    expect(content).toContain("· [2026-07-01](");
  });

  it("keeps the post_id a quoted string so a YAML reader cannot round it", () => {
    expect(build().content).toMatch(/^post_id: "\d{19}"$/m);
  });

  const titleOf = (content: string) =>
    build({ post: post({ content }) }).content.split("\n").find((line) => line.startsWith("title:")) ?? "";

  it("escapes quotes in the title and keeps the frontmatter to one line per scalar", () => {
    expect(titleOf('He said "ship it"\nthen left')).toBe('title: "Post by @ExampleUser: He said \\"ship it\\" then left"');
  });

  it("cuts a long title at a sentence boundary, with no ellipsis", () => {
    const text =
      "This is a long synthetic sentence that stays under eighty characters. This second sentence is present so a whole-sentence cut is what the title test sees.";

    expect(titleOf(text)).toBe('title: "Post by @ExampleUser: This is a long synthetic sentence that stays under eighty characters."');
  });

  it("packs whole sentences while they fit", () => {
    expect(titleOf("Short one. Another short. A third sentence that runs on well past the limit so it cannot be included at all, sorry.")).toBe(
      'title: "Post by @ExampleUser: Short one. Another short."'
    );
  });

  it("falls back to a word boundary with an ellipsis, never cutting a word", () => {
    const title = titleOf("alpha ".repeat(30));

    expect(title).toMatch(/alpha…"$/);
    expect(title.length).toBeLessThan(120);
    expect(titleOf("supercalifragilistic ".repeat(8))).toMatch(/supercalifragilistic…"$/);
  });

  it("leaves URLs out of the title and trailing punctuation off the word-boundary cut", () => {
    expect(titleOf("Read this https://t.co/abc12345 now, because the thing we keep saying is that long titles, truncated, hurt")).toBe(
      'title: "Post by @ExampleUser: Read this now, because the thing we keep saying is that long titles, truncated…"'
    );
  });

  it("does not leave a dangling ellipsis on a title that fits", () => {
    expect(titleOf("A short post")).toBe('title: "Post by @ExampleUser: A short post"');
  });

  it("carries the full post text in the body", () => {
    const text = "word ".repeat(200).trim();
    expect(build({ post: post({ content: text }) }).content).toContain(text);
  });

  it("appends the author's own thread in order", () => {
    const { content } = build({
      thread: [
        post({ postId: "2", content: "second part" }),
        post({ postId: "3", content: "third part" }),
      ],
    });

    expect(content.indexOf("second part")).toBeLessThan(content.indexOf("third part"));
    expect(content).toContain("## Thread");
  });

  it("omits the thread heading when there is no thread", () => {
    expect(build().content).not.toContain("## Thread");
  });

  it("embeds downloaded images as path-qualified wikilinks", () => {
    const url = "https://pbs.twimg.com/media/abc?format=jpg&name=large";
    const { content } = build({
      post: post({ media: [{ type: "image", url }] }),
      attachments: new Map([[url, "SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg"]]),
      linkStyle: "wikilink",
    });

    expect(content).toContain("![[SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg]]");
    expect(content).not.toContain("pbs.twimg.com");
  });

  it("embeds downloaded images as relative markdown images in the markdown style (argus#1128)", () => {
    const url = "https://pbs.twimg.com/media/abc?format=jpg&name=large";
    const poster = "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/p.jpg";
    const { content } = build({
      post: post({ media: [{ type: "image", url }, { type: "video", url: "blob:https://x.com/1", thumbnailUrl: poster }] }),
      attachments: new Map([
        [url, "SOURCES/attachments/x_exampleuser_9100000000000000001_1.jpg"],
        [poster, "SOURCES/attachments/p.jpg"],
      ]),
      linkStyle: "markdown",
    });

    expect(content).toContain("![x_exampleuser_9100000000000000001_1.jpg](attachments/x_exampleuser_9100000000000000001_1.jpg)");
    expect(content).toContain("![p.jpg](attachments/p.jpg)");
    expect(content).not.toContain("![[");
  });

  it("falls back to a plain link when an image was not downloaded", () => {
    const url = "https://pbs.twimg.com/media/abc?format=jpg&name=large";
    const { content } = build({ post: post({ media: [{ type: "image", url }] }) });

    expect(content).toContain(`[image](${url})`);
  });

  it("links a video back to the post, embedding its poster when there is one", () => {
    const poster = "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/p.jpg";
    const { content } = build({
      post: post({ media: [{ type: "video", url: "blob:https://x.com/1", thumbnailUrl: poster }] }),
      attachments: new Map([[poster, "SOURCES/attachments/p.jpg"]]),
    });

    expect(content).toContain("![p.jpg](attachments/p.jpg)");
    expect(content).toContain("[Video](https://x.com/ExampleUser/status/9100000000000000001)");
    expect(content).not.toContain("blob:");
  });

  it("adds each linked article under its own heading", () => {
    const { content } = build({ linked: [{ url: "https://github.com/rtk-ai/rtk", markdown: "# RTK\n\nA proxy." }] });

    expect(content).toContain("## Linked article (https://github.com/rtk-ai/rtk)");
    expect(content).toContain("# RTK\n\nA proxy.");
  });

  it("keeps the clippings tag that every existing source note carries", () => {
    expect(build().content).toContain("tags:\n  - clippings\n  - twitter");
  });

  it("lists the expanded links in the front matter and under ## Links", () => {
    const { content } = build({ links: ["https://tools.example.com/", "https://github.com/a/b"] });

    expect(content).toContain('links:\n  - "https://tools.example.com/"\n  - "https://github.com/a/b"\n');
    expect(content).toContain("## Links\n\n- https://tools.example.com/\n- https://github.com/a/b\n");
  });

  it("has no links field or section when there are none", () => {
    const { content } = build();

    expect(content).not.toContain("links:");
    expect(content).not.toContain("## Links");
  });

  it("puts ## Links after the thread and before linked articles", () => {
    const { content } = build({
      thread: [post({ postId: "2", content: "second" })],
      links: ["https://a.example/"],
      linked: [{ url: "https://a.example/", markdown: "Body" }],
    });

    expect(content.indexOf("## Thread")).toBeLessThan(content.indexOf("## Links"));
    expect(content.indexOf("## Links")).toBeLessThan(content.indexOf("## Linked article"));
  });

  it("renders shell-command lines in a fenced code block", () => {
    const { content } = build({
      post: post({ content: "Install it:\nnpx example-cli@latest --skill demo\nThen restart." }),
    });

    expect(content).toContain(
      "Install it:\n```sh\nnpx example-cli@latest --skill demo\n```\nThen restart."
    );
  });

  it("groups consecutive command lines into one block and recognises the usual tools", () => {
    const { content } = build({ post: post({ content: "pnpm add foo\n$ curl -fsSL https://x.example/i.sh | sh\nbrew install bar\ngit clone https://github.com/a/b" }) });

    expect(content).toContain("```sh\npnpm add foo\ncurl -fsSL https://x.example/i.sh | sh\nbrew install bar\ngit clone https://github.com/a/b\n```");
  });

  it("does not fence prose that merely starts with a tool name", () => {
    const { content } = build({ post: post({ content: "Git is great.\nnpm is a registry" }) });

    expect(content).not.toContain("```");
  });

  it("fences commands in thread parts too", () => {
    const { content } = build({ thread: [post({ postId: "2", content: "run\nnpm install -g thing" })] });

    expect(content).toContain("```sh\nnpm install -g thing\n```");
  });
});
