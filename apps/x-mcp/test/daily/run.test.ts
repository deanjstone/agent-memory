import { describe, expect, it } from "vitest";
import { runDailyPull, type DailyDeps } from "../../src/daily/run";

type Step = "ingest" | "distil";

function harness(exitCodes: Partial<Record<Step, number>>, ensure?: DailyDeps["ensureReauthIssue"]) {
  const steps: Array<{ step: Step; args: string[] }> = [];
  const ensured: string[] = [];
  const deps: DailyDeps = {
    runStep: async (step, args) => {
      steps.push({ step, args });
      return exitCodes[step] ?? 0;
    },
    ensureReauthIssue:
      ensure ??
      (async (detail) => {
        ensured.push(detail);
        return { action: "created", number: 1 };
      }),
    log: () => undefined,
  };
  return { deps, steps, ensured };
}

const options = { vault: "/v", ingestMax: 20, distilMax: 25 };

describe("runDailyPull", () => {
  it("runs ingest, then distil, capped, and exits 0", async () => {
    const { deps, steps, ensured } = harness({});
    const code = await runDailyPull(deps, options);

    expect(code).toBe(0);
    expect(steps.map((s) => s.step)).toEqual(["ingest", "distil"]);
    expect(steps[0].args).toEqual(["--vault", "/v", "--max", "20"]);
    expect(steps[1].args).toEqual(["--vault", "/v", "--max", "25"]);
    expect(ensured).toEqual([]);
  });

  it("on session expiry: ensures the re-auth issue once, never retries, skips distil, exits non-zero", async () => {
    const { deps, steps, ensured } = harness({ ingest: 2 });
    const code = await runDailyPull(deps, options);

    expect(code).toBe(2);
    expect(steps.filter((s) => s.step === "ingest")).toHaveLength(1);
    expect(steps.map((s) => s.step)).toEqual(["ingest"]);
    expect(ensured).toHaveLength(1);
  });

  it("a failing issue tracker does not turn expiry into success or a retry", async () => {
    const { deps, steps } = harness({ ingest: 2 }, async () => {
      throw new Error("gh: not logged in");
    });
    const code = await runDailyPull(deps, options);

    expect(code).toBe(2);
    expect(steps.map((s) => s.step)).toEqual(["ingest"]);
  });

  it("an ordinary ingest failure files no issue, still runs distil, and exits 1", async () => {
    const { deps, steps, ensured } = harness({ ingest: 1 });
    const code = await runDailyPull(deps, options);

    expect(code).toBe(1);
    expect(ensured).toEqual([]);
    expect(steps.map((s) => s.step)).toEqual(["ingest", "distil"]);
  });

  it("a distil failure after a good ingest exits 1", async () => {
    const { deps } = harness({ distil: 1 });
    expect(await runDailyPull(deps, options)).toBe(1);
  });

  it("an ingest failure is not hidden by a good distil", async () => {
    const { deps } = harness({ ingest: 1, distil: 0 });
    expect(await runDailyPull(deps, options)).toBe(1);
  });
});

describe("spawnCliStep", () => {
  it("passes the child's exit code through, so ingest's 2 reaches runDailyPull", async () => {
    const { spawnCliStep } = await import("../../src/daily/run");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "x-daily-step-"));
    try {
      const cli = join(dir, "cli.js");
      writeFileSync(cli, "process.exit(process.argv[2] === 'ingest' ? 2 : 0);\n");
      const runStep = spawnCliStep(cli);
      expect(await runStep("ingest", [])).toBe(2);
      expect(await runStep("distil", [])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
