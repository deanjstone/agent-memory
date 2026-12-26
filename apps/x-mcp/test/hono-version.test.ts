import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// GHSA-fchq-xxfc-3c5m: hono below 4.13.26 is vulnerable. hono reaches x-mcp only through
// @modelcontextprotocol/sdk, so the lockfile is the thing to check: every resolved hono
// version must be at or above the first patched release.

const FIRST_PATCHED = [4, 13, 26];
const packageDir = fileURLToPath(new URL("..", import.meta.url));

function resolvedHonoVersions(lockfile: string): string[] {
  const versions = new Set<string>();
  for (const match of lockfile.matchAll(/^ {2}hono@(\d+\.\d+\.\d+)\s*:/gm)) {
    versions.add(match[1]);
  }
  return [...versions];
}

function isPatched(version: string): boolean {
  const parts = version.split(".").map(Number);
  for (let index = 0; index < FIRST_PATCHED.length; index += 1) {
    if (parts[index] !== FIRST_PATCHED[index]) {
      return parts[index] > FIRST_PATCHED[index];
    }
  }
  return true;
}

describe("pnpm-lock.yaml", () => {
  it("resolves hono only at 4.13.26 or later", () => {
    const lockfile = readFileSync(join(packageDir, "pnpm-lock.yaml"), "utf8");
    const versions = resolvedHonoVersions(lockfile);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((version) => !isPatched(version))).toEqual([]);
  });
});
