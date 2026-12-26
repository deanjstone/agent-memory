import { describe, expect, it } from "vitest";

// vitest 3.2.7 times a worker-to-main RPC out after 60 s, not configurable (x-mcp#14). The
// worker reads the reply on its event loop, and a file of synchronous tests (spawnSync,
// execFileSync) runs back to back without a turn of it, so on a loaded runner a file that
// blocks 60 s in total fails `pnpm test` with `Timeout calling "onTaskUpdate"` although every
// test passed. test/setup.ts yields one event-loop turn after each test; these two tests fail
// without it.
describe("the event loop turns between tests", () => {
  let turned = false;

  it("schedules a macrotask and ends", () => {
    setImmediate(() => {
      turned = true;
    });
  });

  it("sees it ran before this test started", () => {
    expect(turned).toBe(true);
  });
});
