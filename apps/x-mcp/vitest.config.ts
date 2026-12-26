import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Yields one event-loop turn after each test; see test/setup.ts (x-mcp#14).
    setupFiles: ["test/setup.ts"],
    // publish.test.ts and deploy-host-guard.test.ts spawn git and bash. On the loaded
    // self-hosted runner publish.test.ts took 34.7s against 2.5s locally, and one case
    // tripped the 5s default (argus#1008 CI).
    testTimeout: 30_000,
    // beforeEach hooks run git too (test/save-post.test.ts builds a bare remote and a clone, six
    // spawns). On the same runner, in a 475 s whole-suite run, that hook passed the 10s default and
    // failed Daily full with "Hook timed out in 10000ms" (x-mcp#14), so hooks get the tests' budget.
    hookTimeout: 30_000,
  },
});
