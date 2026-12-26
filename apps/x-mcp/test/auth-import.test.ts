import { describe, expect, it } from "vitest";

import {
  CookieImportError,
  REQUIRED_COOKIES,
  fromTokens,
  toStorageState,
} from "../src/auth-import";

const authToken = { name: "auth_token", value: "a".repeat(40), domain: ".x.com" };
const ct0 = { name: "ct0", value: "b".repeat(32), domain: ".x.com" };

describe("toStorageState", () => {
  it("accepts a browser extension's cookie array", () => {
    const state = toStorageState([authToken, ct0]);

    expect(state.cookies.map((c) => c.name).sort()).toEqual(["auth_token", "ct0"]);
    expect(state.origins).toEqual([]);
  });

  it("accepts a Playwright storage state unchanged in shape", () => {
    const state = toStorageState({ cookies: [authToken, ct0], origins: [] });

    expect(state.cookies).toHaveLength(2);
  });

  it("drops cookies for unrelated domains", () => {
    // A whole-jar export routinely carries every site the browser has visited.
    const state = toStorageState([
      authToken,
      ct0,
      { name: "SID", value: "x", domain: ".google.com" },
      { name: "cf_clearance", value: "y", domain: ".cloudflare.com" },
    ]);

    expect(state.cookies.map((c) => c.name).sort()).toEqual(["auth_token", "ct0"]);
  });

  it("keeps twitter.com cookies alongside x.com ones", () => {
    const state = toStorageState([authToken, { ...ct0, domain: ".twitter.com" }]);

    expect(state.cookies).toHaveLength(2);
  });

  it.each([
    ["strict", "Strict"],
    ["no_restriction", "None"],
    ["none", "None"],
    ["lax", "Lax"],
    ["unspecified", "Lax"],
    [undefined, "Lax"],
  ])("maps sameSite %s to %s", (input, expected) => {
    const state = toStorageState([{ ...authToken, sameSite: input }, ct0]);

    expect(state.cookies.find((c) => c.name === "auth_token")?.sameSite).toBe(expected);
  });

  it("converts expirationDate to an integer expires", () => {
    const state = toStorageState([{ ...authToken, expirationDate: 1788000000.523 }, ct0]);

    expect(state.cookies.find((c) => c.name === "auth_token")?.expires).toBe(1788000000);
  });

  it("marks a cookie with no expiry as a session cookie", () => {
    const state = toStorageState([authToken, ct0]);

    expect(state.cookies.find((c) => c.name === "auth_token")?.expires).toBe(-1);
  });

  it("leading-dots a bare domain", () => {
    const state = toStorageState([{ ...authToken, domain: "x.com" }, ct0]);

    expect(state.cookies.find((c) => c.name === "auth_token")?.domain).toBe(".x.com");
  });

  it("rejects a file that is neither shape", () => {
    expect(() => toStorageState({ nope: true })).toThrow(CookieImportError);
  });

  it("rejects an export missing ct0", () => {
    // Loads fine, browses signed out — worth catching at import rather than
    // three scrapes later.
    expect(() => toStorageState([authToken])).toThrow(/ct0/);
  });

  it("rejects an export missing auth_token", () => {
    expect(() => toStorageState([ct0])).toThrow(/auth_token/);
  });

  it("treats an empty cookie value as missing", () => {
    expect(() => toStorageState([authToken, { ...ct0, value: "" }])).toThrow(CookieImportError);
  });

  it("skips malformed entries without crashing", () => {
    const state = toStorageState([null, "nonsense", 42, authToken, ct0]);

    expect(state.cookies).toHaveLength(2);
  });
});

describe("fromTokens", () => {
  it("builds a usable state from the two tokens", () => {
    const state = fromTokens(authToken.value, ct0.value);

    expect(state.cookies.map((c) => c.name).sort()).toEqual([...REQUIRED_COOKIES].sort());
    expect(state.cookies.every((c) => c.domain === ".x.com")).toBe(true);
  });

  it("trims whitespace pasted in from devtools", () => {
    const state = fromTokens(`  ${authToken.value}\n`, ` ${ct0.value} `);

    expect(state.cookies.find((c) => c.name === "auth_token")?.value).toBe(authToken.value);
  });

  it("marks auth_token httpOnly and ct0 not", () => {
    const state = fromTokens(authToken.value, ct0.value);

    expect(state.cookies.find((c) => c.name === "auth_token")?.httpOnly).toBe(true);
    expect(state.cookies.find((c) => c.name === "ct0")?.httpOnly).toBe(false);
  });

  it("rejects a blank token", () => {
    expect(() => fromTokens("", ct0.value)).toThrow(CookieImportError);
    expect(() => fromTokens(authToken.value, "   ")).toThrow(CookieImportError);
  });
});
