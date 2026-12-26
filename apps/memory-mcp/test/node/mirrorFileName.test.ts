// src/utils/mirrorFileName.ts imports nothing so it can be compiled beside the
// runtime scripts (tsconfig.shared.json, argus#747). Its type-prefix list is
// therefore a copy, pinned here to the two lists it was copied from.
import { describe, expect, it } from "vitest";
import { LEGACY_MEMORY_TYPE_VALUES, MEMORY_TYPE_VALUES } from "../../src/constants.js";
import { KNOWN_TYPE_PREFIX_VALUES } from "../../src/utils/mirrorFileName.js";

describe("mirrorFileName's type prefixes", () => {
  it("are exactly the v2 types plus the retired v1 ones", () => {
    expect([...KNOWN_TYPE_PREFIX_VALUES].sort()).toEqual(
      [...new Set<string>([...MEMORY_TYPE_VALUES, ...LEGACY_MEMORY_TYPE_VALUES])].sort()
    );
  });
});
