import { describe, expect, it, vi } from "vitest";

import { expandLinks, externalLinks, isThin } from "../../src/ingest/expand";

describe("externalLinks", () => {
  it("keeps links whose displayed text is not an x.com page", () => {
    const links = externalLinks([
      { href: "https://t.co/aaa", text: "github.com/rtk-ai/rtk" },
      { href: "https://t.co/bbb", text: "x.com/someone/status/1" },
      { href: "https://t.co/ccc", text: "twitter.com/a/status/2" },
      { href: "https://x.com/someone", text: "@someone" },
      { href: "https://x.com/hashtag/ai", text: "#ai" },
      { href: "https://t.co/aaa", text: "github.com/rtk-ai/rtk" },
    ]);

    expect(links).toEqual(["https://t.co/aaa"]);
  });

  it("ignores non-http hrefs and media CDN links", () => {
    expect(
      externalLinks([
        { href: "javascript:void(0)", text: "x" },
        { href: "https://pbs.twimg.com/media/a.jpg", text: "" },
      ])
    ).toEqual([]);
  });
});

describe("isThin", () => {
  const links = ["https://t.co/a"];

  it("is thin when the text is short once URLs are stripped and a link exists", () => {
    expect(isThin(["Read this https://github.com/rtk-ai/rtk github.com/rtk-ai/rtk"], links)).toBe(true);
  });

  it("is not thin when the text is long enough on its own", () => {
    expect(isThin(["word ".repeat(60)], links)).toBe(false);
  });

  it("is not thin when there is no link to expand", () => {
    expect(isThin(["short"], [])).toBe(false);
  });

  it("counts the thread's text, so a long thread is not expanded", () => {
    expect(isThin(["short", "word ".repeat(60)], links)).toBe(false);
  });
});

describe("expandLinks", () => {
  it("returns each article the runner could fetch, in order", async () => {
    const run = vi.fn(async (url: string) => (url.endsWith("bad") ? null : `# ${url}`));
    const out = await expandLinks(["https://a.example/one", "https://a.example/bad", "https://a.example/two"], run);

    expect(out).toEqual([
      { url: "https://a.example/one", markdown: "# https://a.example/one" },
      { url: "https://a.example/two", markdown: "# https://a.example/two" },
    ]);
  });

  it("stops after two articles", async () => {
    const run = vi.fn(async () => "body");
    const out = await expandLinks(["https://a/1", "https://a/2", "https://a/3"], run);

    expect(out).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("drops an empty result", async () => {
    expect(await expandLinks(["https://a/1"], async () => "  ")).toEqual([]);
  });
});
