import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { scrapeComments } from "../src/scrapers/comment-scraper";

const FIXTURE_HTML = readFileSync(resolve(__dirname, "fixtures/comment-thread-recommended.html"), "utf8");

/**
 * Runs the real scraper in headless Chromium against a saved thread page. The
 * page is loaded with setContent, so its URL contains "about:blank" and the
 * scraper skips navigation; the scroll loop ends on its own time budget.
 */
describe("scrapeComments on a thread with a recommended-posts block", () => {
  let browser: Browser;

  // A cold Chromium launch on a loaded runner can pass the 30 s hook budget, so this hook gets its own.
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser.close();
  });

  const scrapeFixture = async (page: Page) => {
    await page.setContent(FIXTURE_HTML);
    await page.waitForSelector('article[data-testid="tweet"]');
    // Pass the page's own URL so the scraper never navigates away from the fixture.
    return scrapeComments(page, page.url(), {
      maxPosts: 50,
      scrollTimeout: 5000,
      waitBetweenScrolls: 10,
    });
  };

  it("returns only the replies in the requested post's thread", async () => {
    const page = await browser.newPage();
    try {
      const comments = await scrapeFixture(page);

      expect(comments.map((comment) => comment.commentId)).toEqual(["201", "202"]);
    } finally {
      await page.close();
    }
  });

  it("never returns a recommended post, whatever its engagement", async () => {
    const page = await browser.newPage();
    try {
      const comments = await scrapeFixture(page);
      const authors = comments.map((comment) => comment.author.username);

      expect(authors).not.toContain("stranger");
      expect(authors).not.toContain("stranger2");
    } finally {
      await page.close();
    }
  });
});
