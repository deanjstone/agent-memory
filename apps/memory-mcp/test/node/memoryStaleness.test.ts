import { describe, expect, it } from "vitest";
import { isMemoryOutOfDate } from "../../src/utils/memoryStaleness.js";

describe("memory staleness", () => {
  const now = new Date("2026-12-07T00:00:00.000Z");

  it("treats a memory with no lifecycle fields as current", () => {
    expect(isMemoryOutOfDate({}, now)).toBe(false);
  });

  it("treats stale, superseded, and deprecated statuses as out of date", () => {
    for (const status of ["stale", "superseded", "deprecated"]) {
      expect(isMemoryOutOfDate({ status }, now)).toBe(true);
    }
  });

  it("treats a stale_after instant as stale at the instant itself", () => {
    expect(isMemoryOutOfDate({ stale_after: "2026-12-07T00:00:00Z" }, now)).toBe(true);
    expect(isMemoryOutOfDate({ stale_after: "2026-12-07T00:00:01Z" }, now)).toBe(false);
  });

  it("treats a malformed stale_after value as out of date", () => {
    expect(isMemoryOutOfDate({ stale_after: "not-a-date" }, now)).toBe(true);
  });
});
