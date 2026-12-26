import { describe, expect, it } from "vitest";

import { isListCutOff, toBookmarkJson } from "../src/bookmark-json";
import { resolveShortLink } from "../src/ingest/links";
import { fuller } from "../src/ingest/plan";
import type { TwitterPost } from "../src/types";
import { stub } from "./stub";

function post(overrides: Partial<TwitterPost> = {}): TwitterPost {
  return {
    postId: "1234567890",
    url: "https://x.com/someone/status/1234567890",
    content: "a".repeat(400),
    timestamp: new Date("2026-08-11T09:15:00.000Z"),
    author: {
      userId: "someone",
      username: "someone",
      displayName: "Some One",
    },
    media: [],
    metrics: {
      likesCount: 12,
      retweetsCount: 3,
      quotesCount: 0,
      repliesCount: 1,
      impressionsCount: 900,
      bookmarksCount: 4,
    },
    engagementRate: 1.78,
    ...overrides,
  };
}

/** A t.co resolver backed by a fake HEAD: each short link redirects once to its target. */
function tcoResolver(targets: Record<string, string>) {
  const fakeFetch = async (url: string) => {
    const location = targets[url];
    if (!location) return new Response(null, { status: 404 });
    return new Response(null, { status: 301, headers: { location } });
  };
  return (url: string) => resolveShortLink(url, fakeFetch);
}

describe("toBookmarkJson", () => {
  it("does not truncate the post text", async () => {
    // The discovery tools cut previews at 100 chars; bookmarks feed
    // inbox-process and must carry the whole body.
    const json = await toBookmarkJson(post());

    expect(json.text).toHaveLength(400);
    expect(json.text.endsWith("...")).toBe(false);
  });

  it("emits the field names x_bookmarks_ingest.mjs normalises", async () => {
    const json = await toBookmarkJson(post());

    // Mirrors the `pick()` paths in the vault's old x_bookmarks_ingest.mjs.
    expect(json.id).toBe("1234567890");
    expect(json.text).toBeTypeOf("string");
    expect(json.createdAt).toBe("2026-08-11T09:15:00.000Z");
    expect(json.author.username).toBe("someone");
    expect(json.author.name).toBe("Some One");
    expect(json.media).toEqual([]);
  });

  it("carries displayName alongside name", async () => {
    const json = await toBookmarkJson(post());

    expect(json.author.displayName).toBe(json.author.name);
  });

  it("serialises the timestamp as an ISO string", async () => {
    const json = await toBookmarkJson(post());

    expect(json.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("survives a timestamp that is not a Date", async () => {
    // extractPostFromElement builds `new Date(dateTime)`, but a post round-tripped
    // through JSON arrives with a string here.
    const json = await toBookmarkJson(post({ timestamp: stub<Date>("2026-08-11") }));

    expect(json.createdAt).toBe("2026-08-11");
  });

  it("keeps the canonical post URL", async () => {
    const json = await toBookmarkJson(post());

    expect(json.url).toBe("https://x.com/someone/status/1234567890");
  });

  it("returns links as an empty list when the post has none", async () => {
    const json = await toBookmarkJson(post({ links: undefined }));

    expect(json.links).toEqual([]);
  });

  it("returns a post whose only link is a card with that card's resolved URL in links", async () => {
    // A card post has no inline text: the only thing it points at is the card's t.co.
    const json = await toBookmarkJson(
      post({ content: "", links: ["https://t.co/cardabc"] }),
      tcoResolver({ "https://t.co/cardabc": "https://example.com/article/long-read" })
    );

    expect(json.links).toEqual(["https://example.com/article/long-read"]);
  });

  it("resolves every inline t.co link to its final URL", async () => {
    const json = await toBookmarkJson(
      post({
        content: "two things https://t.co/one and https://t.co/two",
        links: ["https://t.co/one", "https://t.co/two"],
      }),
      tcoResolver({
        "https://t.co/one": "https://github.com/owner/repo",
        "https://t.co/two": "https://example.org/notes",
      })
    );

    expect(json.links).toEqual(["https://github.com/owner/repo", "https://example.org/notes"]);
  });

  it("keeps a t.co link it cannot resolve rather than dropping it", async () => {
    const json = await toBookmarkJson(
      post({ links: ["https://t.co/dead"] }),
      tcoResolver({})
    );

    expect(json.links).toEqual(["https://t.co/dead"]);
  });

  it("dedupes links that resolve to the same address", async () => {
    const json = await toBookmarkJson(
      post({ links: ["https://t.co/a", "https://t.co/b"] }),
      tcoResolver({
        "https://t.co/a": "https://example.com/same",
        "https://t.co/b": "https://example.com/same",
      })
    );

    expect(json.links).toEqual(["https://example.com/same"]);
  });

  it("keeps a quoted post's text, URL and links in the saved record", async () => {
    const quoted = post({
      postId: "999",
      url: "https://x.com/otherperson/status/999",
      content: "the repo is here https://t.co/quotedrepo",
      author: { userId: "otherperson", username: "otherperson", displayName: "Other Person" },
      links: ["https://t.co/quotedrepo"],
    });
    const json = await toBookmarkJson(
      post({ quotedPost: quoted }),
      tcoResolver({ "https://t.co/quotedrepo": "https://github.com/someone/tool" })
    );

    expect(json.quotedPost).toEqual({
      id: "999",
      url: "https://x.com/otherperson/status/999",
      text: "the repo is here https://t.co/quotedrepo",
      author: { username: "otherperson", displayName: "Other Person" },
      links: ["https://github.com/someone/tool"],
    });
  });

  it("omits quotedPost when the bookmark is not a quote post", async () => {
    const json = await toBookmarkJson(post());

    expect(json.quotedPost).toBeUndefined();
  });
});

describe("isListCutOff", () => {
  it("flags a bookmark-list text that X cut at Show more", () => {
    expect(isListCutOff("the first part of a long post… Show more")).toBe(true);
    expect(isListCutOff("the first part of a long post Show more")).toBe(true);
  });

  it("flags a text ending in an ellipsis", () => {
    expect(isListCutOff("the first part of a long post…")).toBe(true);
    expect(isListCutOff("the first part of a long post...")).toBe(true);
  });

  it("does not flag a complete post", () => {
    expect(isListCutOff("a complete post.")).toBe(false);
  });
});

describe("a bookmark cut short by the list", () => {
  it("takes the permalink's whole text and keeps the listed links", () => {
    const listed = post({
      content: "The first paragraph of a long post… Show more",
      links: ["https://t.co/listed"],
    });
    const permalink = post({
      content: "The first paragraph of a long post, then the rest of it in full.",
      links: ["https://t.co/permalink"],
    });

    expect(isListCutOff(listed.content)).toBe(true);
    const restored = fuller(listed, permalink);

    expect(restored.content).toBe(permalink.content);
    expect(restored.links).toEqual(["https://t.co/listed", "https://t.co/permalink"]);
  });

  it("keeps the listed copy when the permalink is not longer", () => {
    const listed = post({ content: "A complete post, read whole from the list." });

    expect(fuller(listed, post({ content: "short" }))).toBe(listed);
  });
});
