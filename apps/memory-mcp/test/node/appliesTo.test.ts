// argus#268's validation rule. The field only earns its place by being
// queryable, so the tests that matter are the rejections — a validator that
// accepted whatever it was handed would reproduce the prose situation it
// exists to replace, just inside a frontmatter key instead of a sentence.
import { describe, expect, it } from "vitest";
import {
  appliesToSchema,
  appliesToScopeError,
  isBroadDomain,
  isValidAppliesToScope,
} from "../../src/utils/appliesTo.js";
import { APPLIES_TO_BROAD_DOMAINS, MAX_APPLIES_TO_SCOPES } from "../../src/constants.js";

describe("isValidAppliesToScope", () => {
  it("accepts every broad domain on the allowlist", () => {
    for (const domain of APPLIES_TO_BROAD_DOMAINS) {
      expect(isValidAppliesToScope(domain)).toBe(true);
      expect(isBroadDomain(domain)).toBe(true);
    }
  });

  it("accepts repo names in the shapes GitHub actually produces", () => {
    for (const repo of ["argus", "budget", "argus-config", "sys-admin", "cmdpal-sample", "atto1", "a.b_c-d"]) {
      expect(isValidAppliesToScope(repo)).toBe(true);
      expect(isBroadDomain(repo)).toBe(false);
    }
  });

  // The failure mode the corpus exhibits: the scope written as a sentence.
  it("rejects prose", () => {
    for (const prose of ["all repos", "the WSL2 box", "anything under ~/repos", "argus (and friends)"]) {
      expect(isValidAppliesToScope(prose)).toBe(false);
    }
  });

  it("rejects anything that is not lowercase, so one repo has one spelling", () => {
    expect(isValidAppliesToScope("Argus")).toBe(false);
    expect(isValidAppliesToScope("WSL2")).toBe(false);
    expect(isValidAppliesToScope("argus")).toBe(true);
  });

  it("rejects path-like and empty values", () => {
    for (const bad of ["", " ", "../etc", "deanjstone/argus", "-argus", "argus-", "."]) {
      expect(isValidAppliesToScope(bad)).toBe(false);
    }
  });

  it("rejects a scope longer than the cap", () => {
    expect(isValidAppliesToScope("a".repeat(64))).toBe(true);
    expect(isValidAppliesToScope("a".repeat(65))).toBe(false);
  });

  // Documented limitation, asserted so it is a decision rather than a
  // surprise: a near-miss of a domain is shaped like a repo name and is
  // accepted as one. Telling a typo from a repo that does not exist yet is not
  // decidable from a write path with no repo list.
  it("accepts a near-miss of a broad domain as a repo name", () => {
    expect(isValidAppliesToScope("wsl")).toBe(true);
    expect(isBroadDomain("wsl")).toBe(false);
  });

  it("names the rejected value in the error, not just its position", () => {
    expect(appliesToScopeError("the WSL2 box")).toContain('"the WSL2 box"');
    expect(appliesToScopeError("argus")).toBeNull();
  });
});

// The issue messages joined, as an agent would read them back.
function rejection(scopes: unknown): string {
  const result = appliesToSchema.safeParse(scopes);
  expect(result.success).toBe(false);
  return result.error!.issues.map((issue) => issue.message).join("\n");
}

describe("appliesToSchema", () => {
  it("returns the list deduplicated with order preserved", () => {
    expect(appliesToSchema.parse(["wsl2", "argus", "wsl2"])).toEqual(["wsl2", "argus"]);
  });

  // The column is nullable so "no scope stated" has exactly one
  // representation. Accepting [] would give it a second.
  it("rejects an empty list rather than storing a second spelling of unset", () => {
    expect(rejection([])).toMatch(/at least one scope/);
  });

  it("rejects the whole list when any one scope is invalid", () => {
    expect(rejection(["argus", "all repos", "wsl2"])).toMatch(/"all repos"/);
  });

  it("reports every invalid scope, not only the first", () => {
    expect(rejection(["all repos", "Argus"])).toMatch(/"all repos".*"Argus"/s);
  });

  it("caps the list length", () => {
    const tooMany = Array.from({ length: MAX_APPLIES_TO_SCOPES + 1 }, (_, i) => `repo-${i}`);
    expect(rejection(tooMany)).toMatch(new RegExp(`<=${MAX_APPLIES_TO_SCOPES} items`));
    expect(appliesToSchema.parse(tooMany.slice(0, MAX_APPLIES_TO_SCOPES))).toHaveLength(MAX_APPLIES_TO_SCOPES);
  });
});
