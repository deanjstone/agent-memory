import { describe, expect, it } from "vitest";

import { anchorsToLinks } from "../../src/scrapers/post-scraper";

describe("anchorsToLinks", () => {
  it("is externalLinks over the anchors a tweet article exposes", () => {
    expect(
      anchorsToLinks([
        { href: "https://t.co/a", text: "example.com/post" },
        { href: "https://x.com/someone", text: "@someone" },
      ])
    ).toEqual(["https://t.co/a"]);
  });
});
