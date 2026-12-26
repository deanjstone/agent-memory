// @vitest-environment node
import { describe, expect, it } from "vitest";

import { COOKIE_DOMAIN } from "../src/lib/links";
import { themeCookieDomain } from "../src/lib/theme-cookie-domain";

// The theme cookie is shared across the registry's cookie domain; any other origin keeps it
// host-only (quick-capture#5). The domain comes from the links registry, never a literal.

describe("themeCookieDomain", () => {
  it("shares the cookie across the registry's cookie domain", () => {
    expect(themeCookieDomain(COOKIE_DOMAIN.slice(1))).toBe(COOKIE_DOMAIN);
    expect(themeCookieDomain(`capture${COOKIE_DOMAIN}`)).toBe(COOKIE_DOMAIN);
    expect(themeCookieDomain(`a.b${COOKIE_DOMAIN}`)).toBe(COOKIE_DOMAIN);
  });

  it("keeps the cookie host-only on any other origin", () => {
    expect(themeCookieDomain("localhost")).toBeUndefined();
    expect(themeCookieDomain("phone.example.net")).toBeUndefined();
  });

  it("does not treat a lookalike host as the shared domain", () => {
    expect(themeCookieDomain(`not${COOKIE_DOMAIN.slice(1)}`)).toBeUndefined();
    expect(themeCookieDomain(`${COOKIE_DOMAIN.slice(1)}.example.net`)).toBeUndefined();
  });

  it("is the cookie domain the registry holds", () => {
    expect(COOKIE_DOMAIN).toBe(".example.com");
  });
});
