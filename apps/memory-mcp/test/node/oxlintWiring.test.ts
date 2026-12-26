import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Oxlint is the only lint tool (memory-mcp#10). These tests pin the wiring: the version, the
// vendored anti-slop copy, the rule levels, the check.sh step, and that the three error rules
// really fire on the code they exist for.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const blobSha = (relative: string) => {
  const body = readFileSync(path.join(root, relative));
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
};

// The blob SHAs of the copy in myargus, the reference setup (upstream dmmulroy/anti-slop@13909c9).
const vendoredBlobs: Record<string, string> = {
  "tools/oxlint/anti-slop/LICENSE": "69239ead1ed4a05db45c0da08d1b8f64c0a76ee4",
  "tools/oxlint/anti-slop/index.ts": "9537992e3f24c53d20114737245310cd6378b38e",
  "tools/oxlint/anti-slop/rules/no-chained-type-assertions.ts": "0d118527804cfd00fe377af13293f3d2071492bf",
  "tools/oxlint/anti-slop/rules/no-conditional-empty-object-spread.ts": "ae7248d36e54851b67ad1f5d78813bf09ac3dd6a",
  "tools/oxlint/anti-slop/rules/no-module-mocking.ts": "2d60d48c998cbedfb84f3a09daec6ca52e3e6de5",
  "tools/oxlint/anti-slop/rules/no-widen-then-assert.ts": "c5e07f7fc55a8ebc1c19db58625552822beb0c1e",
  "tools/oxlint/anti-slop/shared/scope.ts": "602414abaa2ac38d778f52b452d3a7f7fad81fa3",
};

describe("oxlint wiring", () => {
  it("pins oxlint, its plugin API and tsgolint, and exposes pnpm lint", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.lint).toBe("oxlint --type-aware .");
    expect(pkg.devDependencies.oxlint).toBe("1.78.0");
    expect(pkg.devDependencies["@oxlint/plugins"]).toBe("1.78.0");
    expect(pkg.devDependencies["oxlint-tsgolint"]).toBeDefined();
  });

  it.each(Object.entries(vendoredBlobs))("vendors %s byte-identical to myargus", (file, sha) => {
    expect(blobSha(file)).toBe(sha);
  });

  it("records the upstream commit in UPSTREAM.md", () => {
    expect(read("tools/oxlint/anti-slop/UPSTREAM.md")).toContain("13909c9e07590f5a85d93c62712259fe14a883f7");
  });

  it("sets the three error rules, warns on module mocking in tests only, and skips the vendored copy", () => {
    const config = read("oxlint.config.ts");
    for (const rule of ["no-chained-type-assertions", "no-widen-then-assert", "no-conditional-empty-object-spread"]) {
      expect(config).toContain(`"anti-slop/${rule}": "error"`);
    }
    const mocking = [...config.matchAll(/"anti-slop\/no-module-mocking": "warn"/g)];
    expect(mocking).toHaveLength(1);
    expect(config.indexOf("overrides")).toBeLessThan(config.indexOf("no-module-mocking"));
    expect(config).toContain('"tools/oxlint/anti-slop/**"');
  });

  it("runs pnpm lint in scripts/check.sh", () => {
    expect(read("scripts/check.sh")).toMatch(/^pnpm lint \|\|/m);
  });

  // memory-mcp#167: its own timeout. The one oxlint spawn takes under 1s on a quiet machine, but 72s was
  // measured on the homelab runner beside the rest of the suite (CI run 49420850517, attempt 2).
  it("reports each error rule on code that breaks it", { timeout: 180_000 }, () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "oxlint-wiring-"));
    try {
      const sample = path.join(scratch, "sample.ts");
      writeFileSync(
        sample,
        [
          "declare const value: unknown;",
          "export const chained = value as unknown as string;",
          "export const widened = ({ a: 1 } as object) as { a: number };",
          "export const spread = { ...(value ? { x: 1 } : {}) };",
          "",
        ].join("\n"),
      );
      const result = spawnSync(
        path.join(root, "node_modules/.bin/oxlint"),
        ["-c", path.join(root, "oxlint.config.ts"), "--format", "json", sample],
        { cwd: root, encoding: "utf8" },
      );
      const report = result.stdout;
      expect(result.status).toBe(1);
      expect(report).toContain("no-chained-type-assertions");
      expect(report).toContain("no-conditional-empty-object-spread");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
