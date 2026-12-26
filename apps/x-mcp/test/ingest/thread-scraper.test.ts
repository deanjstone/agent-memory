import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";

import { scrapePermalink, scrapeThread } from "../../src/scrapers/thread-scraper";
import { scrapePosts } from "../../src/scrapers/post-scraper";
import { stub } from "../stub";
import { post } from "./fixtures";

vi.mock("../../src/scrapers/post-scraper", () => ({ scrapePosts: vi.fn(async () => []) }));
vi.mock("../../src/scrapers/utils", () => ({
  waitForTwitterReady: vi.fn(async () => {}),
  dismissPopups: vi.fn(async () => {}),
}));

const scrapePostsMock = vi.mocked(scrapePosts);

describe("scrapeThread", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens the post's permalink and keeps only the author's later posts", async () => {
    const focal = post({ postId: "100" });
    scrapePostsMock.mockResolvedValue([
      focal,
      post({ postId: "101", content: "part two" }),
      post({ postId: "102", author: { userId: "z", username: "z", displayName: "Z" } }),
    ]);
    const goto = vi.fn(async () => null);
    const page = stub<Page>({ goto, url: () => focal.url });

    const result = await scrapeThread(page, focal);

    expect(goto).toHaveBeenCalledWith(focal.url);
    expect(result.thread.map((p) => p.postId)).toEqual(["101"]);
    expect(result.focal?.postId).toBe("100");
  });

  it("raises when X sends the permalink to the login flow", async () => {
    const focal = post({ postId: "100" });
    const page = stub<Page>({ goto: vi.fn(async () => null), url: () => "https://x.com/i/flow/login" });

    await expect(scrapeThread(page, focal)).rejects.toThrow(/signed out/i);
    expect(scrapePostsMock).not.toHaveBeenCalled();
  });
});

describe("scrapePermalink", () => {
  beforeEach(() => vi.clearAllMocks());

  const url = "https://x.com/ExampleUser/status/100";

  it("finds the post by id on its permalink and returns the author's later posts", async () => {
    const focal = post({ postId: "100" });
    scrapePostsMock.mockResolvedValue([
      post({ postId: "99", content: "earlier" }),
      focal,
      post({ postId: "101", content: "part two" }),
    ]);
    const goto = vi.fn(async () => null);
    const page = stub<Page>({ goto, url: () => url });

    const result = await scrapePermalink(page, { url, postId: "100", thread: true });

    expect(goto).toHaveBeenCalledWith(url);
    expect(result.focal.postId).toBe("100");
    expect(result.thread.map((p) => p.postId)).toEqual(["101"]);
  });

  it("leaves the thread empty when asked not to read it", async () => {
    scrapePostsMock.mockResolvedValue([post({ postId: "100" }), post({ postId: "101" })]);
    const page = stub<Page>({ goto: vi.fn(async () => null), url: () => url });

    const result = await scrapePermalink(page, { url, postId: "100", thread: false });

    expect(result.thread).toEqual([]);
  });

  it("raises when the post is not on its page (deleted, protected or a selector change)", async () => {
    scrapePostsMock.mockResolvedValue([post({ postId: "7" })]);
    const page = stub<Page>({ goto: vi.fn(async () => null), url: () => url });

    await expect(scrapePermalink(page, { url, postId: "100", thread: true })).rejects.toThrow(/post 100 .*not on its page/);
  });

  it("raises when X sends the permalink to the login flow", async () => {
    const page = stub<Page>({ goto: vi.fn(async () => null), url: () => "https://x.com/i/flow/login" });

    await expect(scrapePermalink(page, { url, postId: "100", thread: true })).rejects.toThrow(/signed out/i);
    expect(scrapePostsMock).not.toHaveBeenCalled();
  });
});
