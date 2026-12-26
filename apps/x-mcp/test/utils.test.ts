import { describe, expect, it } from "vitest";

import { isAdElement } from "../src/scrapers/utils";

/**
 * A stand-in element that records every selector `isAdElement` queries and
 * matches none of them, so the test can inspect how ad detection is phrased.
 */
function recordingElement() {
  const selectors: string[] = [];
  return {
    selectors,
    element: {
      $: async (selector: string) => {
        selectors.push(selector);
        return null;
      },
    },
  };
}

describe("isAdElement", () => {
  it("matches the Ad and Promoted labels exactly, not as substrings", async () => {
    // Playwright's `:has-text()` is a case-insensitive substring match, so
    // `span:has-text("Ad")` matched any span containing "ad" (read, add,
    // ahead, ...) and silently dropped real bookmarks as ads.
    const { element, selectors } = recordingElement();

    await isAdElement(element);

    const labelSelectors = selectors.filter((s) => /\b(Ad|Promoted)\b/.test(s));
    expect(labelSelectors.length).toBeGreaterThan(0);
    for (const selector of labelSelectors) {
      expect(selector).not.toContain(":has-text(");
      expect(selector).toContain(":text-is(");
    }
  });

  it("treats a post with a placement tracker as an ad", async () => {
    const element = {
      $: async (selector: string) =>
        selector === '[data-testid="placementTracking"]' ? {} : null,
    };

    await expect(isAdElement(element)).resolves.toBe(true);
  });
});
