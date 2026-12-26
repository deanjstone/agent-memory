import { describe, expect, it } from "vitest";

import { pickPostHref, type StatusAnchor } from "../src/scrapers/post-identity";

const anchor = (overrides: Partial<StatusAnchor> & { href: string }): StatusAnchor => ({
  hasTime: false,
  inQuote: false,
  ...overrides,
});

describe("pickPostHref", () => {
  it("takes the timestamp link of the post itself", () => {
    const href = pickPostHref([
      anchor({ href: "/author_b/status/9100000000000000007", hasTime: true }),
      anchor({ href: "/author_b/status/9100000000000000007/analytics" }),
    ]);

    expect(href).toBe("/author_b/status/9100000000000000007");
  });

  it("does not take the quoted post's link when it comes first in the DOM", () => {
    // A quote post shows the quoted card; if that link wins, the bookmark is
    // recorded as the quoted (older) post and the real one goes missing.
    const href = pickPostHref([
      anchor({ href: "/author_a/status/9100000000000000008", hasTime: true, inQuote: true }),
      anchor({ href: "/author_b/status/9100000000000000007", hasTime: true }),
    ]);

    expect(href).toBe("/author_b/status/9100000000000000007");
  });

  it("prefers a post link outside a quote over one inside it, with no timestamp anywhere", () => {
    const href = pickPostHref([
      anchor({ href: "/author_a/status/9100000000000000008", inQuote: true }),
      anchor({ href: "/author_b/status/9100000000000000007" }),
    ]);

    expect(href).toBe("/author_b/status/9100000000000000007");
  });

  it("ignores links that are not a post permalink", () => {
    const href = pickPostHref([
      anchor({ href: "/author_b/status/9100000000000000007/analytics" }),
      anchor({ href: "/author_b/status/9100000000000000007/photo/1" }),
      anchor({ href: "/author_b/status/9100000000000000007", hasTime: true }),
    ]);

    expect(href).toBe("/author_b/status/9100000000000000007");
  });

  it("falls back to the first status link when nothing better exists", () => {
    const href = pickPostHref([
      anchor({ href: "/a/status/111/analytics" }),
      anchor({ href: "/b/status/222", inQuote: true }),
    ]);

    expect(href).toBe("/b/status/222");
  });

  it("returns null when there is no status link at all", () => {
    expect(pickPostHref([])).toBeNull();
  });
});
