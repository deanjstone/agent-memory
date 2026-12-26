import { defineConfig } from "oxlint";

export default defineConfig({
  ignorePatterns: [
    "**/node_modules/**",
    "**/dist/**",
    "**/dist-types/**",
    "tools/oxlint/anti-slop/**",
    // Vendored from deanjstone/frontend by scripts/vendor-links.sh; never edited here.
    "server/src/lib/links.ts",
    "server/src/lib/links-core.ts",
    "web/src/lib/links.ts",
    "web/src/lib/links-core.ts",
  ],
  jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
  rules: {
    "typescript/no-floating-promises": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/no-conditional-empty-object-spread": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-object-parameters": "warn",
  },
  overrides: [
    {
      files: ["**/*.test.{ts,tsx}", "**/test/**"],
      rules: { "anti-slop/no-module-mocking": "warn" },
    },
  ],
});
