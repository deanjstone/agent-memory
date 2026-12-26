import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { Decision } from "../../src/distil/judge";
import { distilExitCode, formatReport, runDistil } from "../../src/distil/run";
import { MemoryExistsError, MemoryTimeoutError, type MemoryWriter } from "../../src/distil/writer";

async function vault(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "x-run-distil-"));
  await mkdir(path.join(root, "SOURCES"), { recursive: true });
  for (const [id, handle] of [["1", "a"], ["2", "b"]]) {
    await writeFile(
      path.join(root, `SOURCES/x_${handle}_${id}.md`),
      `---\nsource: "https://x.com/${handle}/status/${id}"\npublished: 2026-10-0${id}T00:00:00Z\ntags:\n  - twitter\npost_id: "${id}"\nhandle: ${handle}\nplatform: x\n---\n\ntext ${id}\n`,
    );
  }
  return root;
}

const decision = (slug: string): Decision => ({
  action: "new",
  slug,
  title: slug,
  description: `About ${slug}.`,
  summary: "Summary.",
  gist: "gist",
  topics: ["ai-reference"],
});

function writer(): MemoryWriter & { write: ReturnType<typeof vi.fn> } {
  return { write: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
}

describe("runDistil", () => {
  it("writes each planned memory through the writer", async () => {
    const w = writer();
    const slugs = ["one", "two"];
    const report = await runDistil({ vault: await vault(), judge: async () => decision(slugs.shift() as string), writer: w, dryRun: false });

    expect(w.write).toHaveBeenCalledTimes(2);
    expect(report.written).toEqual(["x-one", "x-two"]);
    expect(report.failed).toEqual([]);
  });

  it("writes nothing in a dry run and prints what it would write", async () => {
    const w = writer();
    const report = await runDistil({ vault: await vault(), judge: async () => decision("one"), writer: w, dryRun: true });

    expect(w.write).not.toHaveBeenCalled();
    const text = formatReport(report, true, { show: true });
    expect(text).toContain("Would create 1 memory");
    expect(text).toContain("x-one");
    expect(text).toContain("](../SOURCES/x_a_1.md)");
    expect(text).toContain("](../SOURCES/x_b_2.md)");
  });

  it("keeps going after a failed write and reports it", async () => {
    const w = writer();
    w.write.mockRejectedValueOnce(new Error("mirror failed")).mockResolvedValue(undefined);
    const slugs = ["one", "two"];
    const report = await runDistil({ vault: await vault(), judge: async () => decision(slugs.shift() as string), writer: w, dryRun: false });

    expect(report.written).toEqual(["x-two"]);
    expect(report.failed).toEqual([{ key: "x-one", reason: "mirror failed" }]);
    expect(formatReport(report, false)).toContain("failed x-one: mirror failed");
  });

  const three = () => {
    const slugs = ["one", "two", "three"];
    return async () => decision(slugs.shift() as string);
  };

  async function vault3(): Promise<string> {
    const root = await vault();
    await writeFile(
      path.join(root, "SOURCES/x_c_3.md"),
      `---\nsource: "https://x.com/c/status/3"\npublished: 2026-10-03T00:00:00Z\ntags:\n  - twitter\npost_id: "3"\nhandle: c\nplatform: x\n---\n\ntext 3\n`,
    );
    return root;
  }

  it("treats a memory that already exists as left for the next run, not a failure", async () => {
    const w = writer();
    w.write.mockRejectedValueOnce(new MemoryExistsError('"x-one" already exists')).mockResolvedValue(undefined);
    const slugs = ["one", "two"];
    const report = await runDistil({ vault: await vault(), judge: async () => decision(slugs.shift() as string), writer: w, dryRun: false });

    expect(report.written).toEqual(["x-two"]);
    expect(report.failed).toEqual([]);
    expect(report.deferred).toEqual([{ key: "x-one", kind: "exists", reason: '"x-one" already exists' }]);
    expect(w.write).toHaveBeenCalledTimes(2);
  });

  it("retries a timed-out write once and counts it written when the retry answers", async () => {
    const w = writer();
    w.write.mockRejectedValueOnce(new MemoryTimeoutError("timed out")).mockResolvedValue(undefined);
    const report = await runDistil({ vault: await vault(), judge: async () => decision("one"), writer: w, dryRun: false });

    expect(w.write).toHaveBeenCalledTimes(2);
    expect(report.written).toEqual(["x-one"]);
    expect(report.deferred).toEqual([]);
  });

  it("leaves a post for the next run when its write times out after the retry", async () => {
    const w = writer();
    w.write.mockRejectedValueOnce(new MemoryTimeoutError("t1")).mockRejectedValueOnce(new MemoryTimeoutError("t2")).mockResolvedValue(undefined);
    const slugs = ["one", "two"];
    const report = await runDistil({ vault: await vault(), judge: async () => decision(slugs.shift() as string), writer: w, dryRun: false });

    expect(report.deferred.map((d) => [d.key, d.kind])).toEqual([["x-one", "timeout"]]);
    expect(report.written).toEqual(["x-two"]);
    expect(report.failed).toEqual([]);
  });

  it("stops after N consecutive timeouts and leaves the remaining writes for the next run", async () => {
    const w = writer();
    w.write.mockRejectedValue(new MemoryTimeoutError("no answer"));
    const report = await runDistil({
      vault: await vault3(),
      judge: three(),
      writer: w,
      dryRun: false,
      maxConsecutiveTimeouts: 3,
    });

    expect(w.write).toHaveBeenCalledTimes(3);
    expect(report.deferred.map((d) => [d.key, d.kind])).toEqual([
      ["x-one", "timeout"],
      ["x-two", "timeout"],
      ["x-three", "stopped"],
    ]);
    expect(report.failed).toEqual([]);
  });

  it("resets the timeout count after a write that gets an answer", async () => {
    const w = writer();
    w.write
      .mockRejectedValueOnce(new MemoryTimeoutError("t"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new MemoryTimeoutError("t"))
      .mockResolvedValue(undefined);
    const report = await runDistil({ vault: await vault3(), judge: three(), writer: w, dryRun: false, maxConsecutiveTimeouts: 2 });

    expect(report.written).toEqual(["x-one", "x-two", "x-three"]);
    expect(report.deferred).toEqual([]);
  });

  it("does not report planned memories as created when their writes were deferred", async () => {
    const w = writer();
    w.write.mockRejectedValue(new MemoryTimeoutError("no answer"));
    const report = await runDistil({ vault: await vault(), judge: async () => decision("one"), writer: w, dryRun: false });

    const text = formatReport(report, false);
    expect(text).toContain("Created 0 memories, updated 0:");
    expect(text).toContain("deferred x-one (memory server timed out): no answer");
    expect(text).not.toContain("Created 1 memory");
  });

  it("does not retry a write that fails for another reason", async () => {
    const w = writer();
    w.write.mockRejectedValue(new Error("mirror failed"));
    const report = await runDistil({ vault: await vault(), judge: async () => decision("one"), writer: w, dryRun: false });

    expect(w.write).toHaveBeenCalledTimes(1);
    expect(report.failed).toHaveLength(1);
  });
});

describe("distilExitCode", () => {
  const empty = { plan: { writes: [], failures: [], pending: 0 }, written: [], failed: [], deferred: [] };

  it("is 0 when every remaining failure is left for the next run", () => {
    const report = { ...empty, deferred: [{ key: "x-a", kind: "timeout" as const, reason: "t" }] };
    expect(distilExitCode(report)).toBe(0);
    expect(formatReport(report, false)).toContain("exit 0");
    expect(formatReport(report, false)).toContain("left for the next run");
  });

  it("is 0 when something was written despite other failures", () => {
    const report = { ...empty, written: ["x-a"], failed: [{ key: "x-b", reason: "boom" }] };
    expect(distilExitCode(report)).toBe(0);
  });

  it("is 1 when nothing was written and a write failed for a non-transient reason", () => {
    const report = { ...empty, failed: [{ key: "x-b", reason: "boom" }] };
    expect(distilExitCode(report)).toBe(1);
    expect(formatReport(report, false)).toContain("exit 1");
    expect(formatReport(report, false)).toContain("not transient");
  });

  it("is 1 when nothing was written and the judge failed every post", () => {
    const report = { ...empty, plan: { writes: [], failures: [{ link: "SOURCES/x_a_1", reason: "claude failed" }], pending: 0 } };
    expect(distilExitCode(report)).toBe(1);
  });

  it("is 0 on a dry run's empty outcome", () => {
    expect(distilExitCode(empty)).toBe(0);
  });
});
