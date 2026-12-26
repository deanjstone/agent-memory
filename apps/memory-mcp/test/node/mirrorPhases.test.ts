// memory-mcp#23: a memory_remember went silent for 120 s+ on homelab and nothing in the
// journal said which mirror phase was slow. These cover the pieces that fix that:
// a phase log that names a hung phase, a bounded command runner, and an overall budget.
import { afterEach, describe, expect, it } from "vitest";
import {
  MirrorTimeoutError,
  boundMs,
  phase,
  remainingMs,
  runBounded,
  setMirrorPhaseSink,
  startPhase,
  withMirrorBudget,
} from "../../src/services/mirrorPhases.js";

let lines: string[] = [];
setMirrorPhaseSink((line) => lines.push(line));

afterEach(() => {
  lines = [];
});

describe("phase log", () => {
  it("writes a start line before the work and a done line with the duration after", async () => {
    const seen: string[] = [];
    await phase("fetch", async () => {
      seen.push(...lines);
    });

    expect(seen).toEqual(["memory-mcp: mirror phase=fetch start"]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^memory-mcp: mirror phase=fetch done ms=\d+ outcome=ok$/);
  });

  it("logs a failed phase and rethrows the original error", async () => {
    const boom = new Error("boom");
    await expect(
      phase("push", async () => {
        throw boom;
      })
    ).rejects.toBe(boom);
    expect(lines[1]).toMatch(/phase=push done ms=\d+ outcome=failed$/);
  });

  it("marks a timeout as timed-out, not failed", async () => {
    await expect(
      phase("push", async () => {
        throw new MirrorTimeoutError("git push timed out after 1s");
      })
    ).rejects.toBeInstanceOf(MirrorTimeoutError);
    expect(lines[1]).toMatch(/outcome=timed-out$/);
  });

  it("ends a started phase only once", () => {
    const handle = startPhase("lock-wait");
    handle.end("ok");
    handle.end("failed");
    expect(lines.filter((line) => line.includes("done"))).toHaveLength(1);
  });
});

describe("runBounded", () => {
  it("returns stdout of a command that finishes", async () => {
    const { stdout } = await runBounded("node", ["-e", "process.stdout.write('hi')"], { timeoutMs: 10_000, what: "node" });
    expect(stdout).toBe("hi");
  });

  it("rejects with the stderr when the command exits non-zero", async () => {
    const failure = await runBounded("node", ["-e", "console.error('nope'); process.exit(3)"], {
      timeoutMs: 10_000,
      what: "node",
    }).catch((err) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(MirrorTimeoutError);
    expect(failure.stderr).toContain("nope");
  });

  it("kills a command that never ends and says which one timed out", async () => {
    const started = Date.now();
    const failure = await runBounded("node", ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 300, what: "git push" }).catch(
      (err) => err
    );
    expect(failure).toBeInstanceOf(MirrorTimeoutError);
    expect(failure.message).toMatch(/git push timed out after 0\.3s/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("never leaves a credential prompt waiting on a terminal", async () => {
    const { stdout } = await runBounded("node", ["-e", "process.stdout.write(String(process.env.GIT_TERMINAL_PROMPT))"], {
      timeoutMs: 10_000,
      what: "node",
    });
    expect(stdout).toBe("0");
  });
});

describe("mirror budget", () => {
  it("has no limit outside a budget", () => {
    expect(remainingMs()).toBe(Infinity);
    expect(boundMs("anything", 5_000)).toBe(5_000);
  });

  it("caps a phase at what is left of the budget", async () => {
    await withMirrorBudget(2, async () => {
      expect(remainingMs()).toBeLessThanOrEqual(2_000);
      expect(boundMs("fetch", 60_000)).toBeLessThanOrEqual(2_000);
      expect(boundMs("fetch", 500)).toBe(500);
    });
  });

  it("refuses to start a phase once the budget is spent, naming the phase", async () => {
    await withMirrorBudget(0.05, async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(() => boundMs("git push", 60_000)).toThrow(MirrorTimeoutError);
      expect(() => boundMs("git push", 60_000)).toThrow(/before git push/);
    });
  });
});
