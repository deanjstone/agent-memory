import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Oxlint is the repo's only lint tool (x-mcp#9): pinned, run by the local check, and the
// anti-slop rules are the byte-identical subset of dmmulroy/anti-slop@13909c9 that the shared config repo holds.

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (relative: string) => readFileSync(new URL(relative, new URL(`file://${root}/`)));
const text = (relative: string) => read(relative).toString("utf8");

const gitBlobSha = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

const VENDORED_BLOBS: Record<string, string> = {
  "tools/oxlint/anti-slop/LICENSE": "69239ead1ed4a05db45c0da08d1b8f64c0a76ee4",
  "tools/oxlint/anti-slop/UPSTREAM.md": "cf6de44a0f7b2330bc831c2b4b52abf8069808c8",
  "tools/oxlint/anti-slop/index.ts": "9537992e3f24c53d20114737245310cd6378b38e",
  "tools/oxlint/anti-slop/rules/no-chained-type-assertions.ts": "0d118527804cfd00fe377af13293f3d2071492bf",
  "tools/oxlint/anti-slop/rules/no-conditional-empty-object-spread.ts": "ae7248d36e54851b67ad1f5d78813bf09ac3dd6a",
  "tools/oxlint/anti-slop/rules/no-module-mocking.ts": "2d60d48c998cbedfb84f3a09daec6ca52e3e6de5",
  "tools/oxlint/anti-slop/rules/no-widen-then-assert.ts": "c5e07f7fc55a8ebc1c19db58625552822beb0c1e",
  "tools/oxlint/anti-slop/shared/scope.ts": "602414abaa2ac38d778f52b452d3a7f7fad81fa3",
};

describe("oxlint wiring", () => {
  const pkg = JSON.parse(text("package.json")) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  it("pins oxlint, its plugin API and the type-aware backend", () => {
    expect(pkg.devDependencies.oxlint).toBe("1.78.0");
    expect(pkg.devDependencies["@oxlint/plugins"]).toBe("1.78.0");
    expect(pkg.devDependencies["oxlint-tsgolint"]).toBe("7.0.2004");
  });

  it("has a lint script that the local check runs", () => {
    expect(pkg.scripts.lint).toBe("oxlint --type-aware .");
    expect(text("scripts/check.sh")).toMatch(/pnpm lint\b/);
  });

  it("enables the anti-slop rules, the mocking one only in tests", () => {
    const config = text("oxlint.config.mts");
    for (const rule of ["no-chained-type-assertions", "no-widen-then-assert", "no-conditional-empty-object-spread"]) {
      expect(config).toContain(`"anti-slop/${rule}": "error"`);
    }
    expect(config).toContain(`"anti-slop/no-module-mocking": "warn"`);
    expect(config).toMatch(/files: \["\*\*\/\*\.test\.\{ts,tsx\}", "\*\*\/test\/\*\*"\]/);
  });

  it("keeps the vendored anti-slop files byte-identical to the pinned blob SHAs", () => {
    const actual = Object.fromEntries(Object.keys(VENDORED_BLOBS).map((file) => [file, gitBlobSha(read(file))]));
    expect(actual).toEqual(VENDORED_BLOBS);
  });
});
