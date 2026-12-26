import { describe, expect, it, vi } from "vitest";

import { collectLinks, resolveShortLink } from "../../src/ingest/links";
import { post } from "./fixtures";

const redirect = (location: string, status = 301) => ({ status, headers: new Headers({ location }) }) as Response;
const ok = () => ({ status: 200, headers: new Headers() }) as Response;

describe("resolveShortLink", () => {
  it("follows a t.co redirect to the real URL without downloading the page", async () => {
    const fetchFn = vi.fn(async () => redirect("https://tools.example.com/"));

    expect(await resolveShortLink("https://t.co/abc", fetchFn)).toBe("https://tools.example.com/");
    expect(fetchFn).toHaveBeenCalledWith("https://t.co/abc", expect.objectContaining({ redirect: "manual", method: "HEAD" }));
  });

  it("follows a chain of short links but stops at a normal host", async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request) =>
      String(url) === "https://t.co/abc" ? redirect("https://t.co/def") : redirect("https://example.com/post")
    );

    expect(await resolveShortLink("https://t.co/abc", fetchFn)).toBe("https://example.com/post");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("leaves a link that is not a t.co URL alone, without a request", async () => {
    const fetchFn = vi.fn();

    expect(await resolveShortLink("https://github.com/a/b", fetchFn)).toBe("https://github.com/a/b");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("keeps the t.co URL when it does not redirect, errors or times out", async () => {
    expect(await resolveShortLink("https://t.co/a", vi.fn(async () => ok()))).toBe("https://t.co/a");
    expect(
      await resolveShortLink("https://t.co/b", vi.fn(async () => { throw new Error("offline"); }))
    ).toBe("https://t.co/b");
  });

  it("resolves a relative Location against the short link", async () => {
    const fetchFn = vi.fn(async () => redirect("/elsewhere"));

    expect(await resolveShortLink("https://t.co/a", fetchFn)).toBe("https://t.co/elsewhere");
  });
});

describe("collectLinks", () => {
  const resolve = vi.fn(async (url: string) => (url === "https://t.co/abc" ? "https://tools.example.com/" : url));

  it("expands t.co hrefs to their real URL, in post order", async () => {
    const links = await collectLinks([post({ links: ["https://t.co/abc"] }), post({ postId: "2", links: ["https://github.com/a/b"] })], resolve);

    expect(links).toEqual(["https://tools.example.com/", "https://github.com/a/b"]);
  });

  it("picks up a full URL written in the text and counts it once against the same expanded link", async () => {
    const links = await collectLinks([post({ content: "Free and MIT: https://tools.example.com", links: ["https://t.co/abc"] })], resolve);

    expect(links).toEqual(["https://tools.example.com/"]);
  });

  it("ignores a URL the text shows cut off by an ellipsis", async () => {
    const links = await collectLinks([post({ content: "see https://github.com/some/very-lo… for more" })], resolve);

    expect(links).toEqual([]);
  });

  it("drops X's own pages and media hosts", async () => {
    const links = await collectLinks(
      [post({ links: [], content: "https://x.com/someone/status/1 and https://pbs.twimg.com/media/a.jpg and https://example.org/x." })],
      resolve
    );

    expect(links).toEqual(["https://example.org/x"]);
  });

  it("strips trailing sentence punctuation from a URL in the text", async () => {
    expect(await collectLinks([post({ content: "(see https://example.org/a), thanks" })], resolve)).toEqual(["https://example.org/a"]);
  });
});
