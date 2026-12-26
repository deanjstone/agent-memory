import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Two projects under one test/ dir: test/node/ needs real Node.js
// (child_process/git, real filesystem) and cannot run inside workerd's
// sandboxed runtime, while test/workers/ needs the real (simulated)
// D1/Vectorize/AI bindings that only the workers pool provides. Vitest 4's
// `projects` field lets each glob run under its own pool/plugins in one config
// instead of two separate vitest invocations.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: ["test/node/**/*.test.ts"],
          setupFiles: ["./test/node/setup.ts"],
          // Same budget as the workers project below, for the same reason:
          // these suites shell out to real git (clones, rebases), and on a
          // contended self-hosted runner one took 5.9s against the 5s default
          // after taking 0.97s on an idle one (argus#432).
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [
          cloudflareTest(async () => {
            const migrationsPath = path.join(__dirname, "migrations");
            const migrations = await readD1Migrations(migrationsPath);

            return {
              // Deliberately not wrangler.jsonc — see wrangler.test.jsonc's
              // header comment for why the AI/Vectorize bindings are omitted
              // from the test config.
              wrangler: { configPath: "./wrangler.test.jsonc" },
              miniflare: {
                // Test-only binding so test/workers/apply-migrations.ts can apply
                // these migrations before each test file runs against real
                // (simulated) D1 storage.
                bindings: { TEST_MIGRATIONS: migrations },
              },
            };
          }),
        ],
        test: {
          name: "workers",
          include: ["test/workers/**/*.test.ts"],
          setupFiles: ["./test/workers/apply-migrations.ts"],
          // vitest's 5000ms default only holds on an idle box: these suites
          // total ~2s unloaded but timed out when both self-hosted runners
          // were busy at once (argus#398). The budget covers miniflare
          // startup under contention; a genuine hang still fails.
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
