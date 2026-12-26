import { afterEach } from "vitest";

// One turn of the worker's event loop after every test, so vitest's RPC replies are read
// between tests. Without it a file of synchronous, process-spawning tests that blocks 60 s in
// total fails `pnpm test` with `Timeout calling "onTaskUpdate"` on a loaded runner, although
// every test passed (x-mcp#14; the 60 s is not configurable in vitest 3.2.7).
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

// The fixtures make temp git repos and commit in them. A machine-wide pre-commit guard (config#2024)
// refuses any commit on `main`, so it failed these tests on a runner and on a workstation although
// the code was fine. Point git at an empty hooks path for every child process this worker spawns:
// the tests keep their commits and their assertions, and only the global hooks are left out.
const existingGitConfigCount = Number(process.env.GIT_CONFIG_COUNT ?? "0");
process.env.GIT_CONFIG_COUNT = String(existingGitConfigCount + 1);
process.env[`GIT_CONFIG_KEY_${existingGitConfigCount}`] = "core.hooksPath";
process.env[`GIT_CONFIG_VALUE_${existingGitConfigCount}`] = "/dev/null";
