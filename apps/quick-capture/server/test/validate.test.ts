import { describe, it, expect } from "vitest";
import { parseCaptureInput } from "../src/validate.js";

const base = { title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea" };

function expectError(raw: unknown, pattern: RegExp) {
  const result = parseCaptureInput(raw);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toMatch(pattern);
}

describe("parseCaptureInput", () => {
  it("accepts a legacy client payload (no vault, no repo) and defaults vault to cortex", () => {
    expect(parseCaptureInput(base)).toEqual({
      ok: true,
      input: { title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea", vault: "cortex" },
    });
  });

  it.each(["idea", "task", "bug"])("accepts capture_type %s in either vault", (captureType) => {
    for (const vault of ["cortex", "context"]) {
      const result = parseCaptureInput({ ...base, capture_type: captureType, vault });
      expect(result.ok).toBe(true);
    }
  });

  it("rejects a context body too long for one memory, but allows it in cortex", () => {
    const long = "x".repeat(9_501);
    expectError({ ...base, vault: "context", body: long }, /body must be 9500 characters or fewer for vault context/);
    expect(parseCaptureInput({ ...base, vault: "cortex", body: long }).ok).toBe(true);
    expect(parseCaptureInput({ ...base, vault: "context", body: "x".repeat(9_500) }).ok).toBe(true);
  });

  it("rejects an unknown capture_type", () => {
    expectError({ ...base, capture_type: "note" }, /capture_type must be one of idea, task, bug, memory/);
  });

  it.each([
    ["title", { body: "b", capture_type: "idea" }],
    ["body", { title: "t", capture_type: "idea" }],
    ["capture_type", { title: "t", body: "b" }],
  ])("rejects a payload missing %s", (_field, raw) => {
    expectError(raw, /required/);
  });

  it("rejects a whitespace-only title or body", () => {
    expectError({ ...base, title: "   " }, /required/);
    expectError({ ...base, body: "\n\n" }, /required/);
  });

  it("rejects a non-object body", () => {
    expectError(undefined, /required/);
    expectError("title=x", /required/);
  });

  it("collapses newlines and runs of whitespace in the title to single spaces", () => {
    const result = parseCaptureInput({ ...base, title: "  Line one\nline\ttwo  " });
    expect(result.ok && result.input.title).toBe("Line one line two");
  });

  it("rejects a title longer than 200 characters", () => {
    expectError({ ...base, title: "x".repeat(201) }, /title must be 200 characters or fewer/);
  });

  it("rejects an unknown vault instead of silently falling back to cortex", () => {
    expectError({ ...base, vault: "CORTEX" }, /vault must be one of cortex, context, cairn/);
  });

  describe("the cairn alias for the context vault", () => {
    it("accepts vault cairn and stores it as context, so existing rows and readers are unchanged", () => {
      expect(parseCaptureInput({ ...base, vault: "cairn" })).toEqual({
        ok: true,
        input: { title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea", vault: "context" },
      });
    });

    it("still accepts vault context", () => {
      expect(parseCaptureInput({ ...base, vault: "context" })).toEqual({
        ok: true,
        input: { title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea", vault: "context" },
      });
    });

    it("applies the context body limit to vault cairn", () => {
      expectError({ ...base, vault: "cairn", body: "x".repeat(9_501) }, /body must be 9500 characters or fewer for vault context/);
      expect(parseCaptureInput({ ...base, vault: "cairn", body: "x".repeat(9_500) }).ok).toBe(true);
    });

    it("accepts a memory capture bound for vault cairn", () => {
      const result = parseCaptureInput({ ...base, capture_type: "memory", vault: "cairn", candidate_type: "fact" });
      expect(result).toEqual({
        ok: true,
        input: {
          title: "Ship the widget",
          body: "Needs a blue button.",
          capture_type: "memory",
          candidate_type: "fact",
          vault: "context",
        },
      });
    });
  });

  it.each([undefined, null, "", "none", "general"])("treats repo %j as no repo", (repo) => {
    const result = parseCaptureInput({ ...base, repo });
    expect(result.ok && "repo" in result.input).toBe(false);
  });

  it("keeps a well-formed repo name", () => {
    const result = parseCaptureInput({ ...base, repo: "argus-config" });
    expect(result.ok && result.input.repo).toBe("argus-config");
  });

  it.each(["deanjstone/homelab", "bad repo", "x\nstatus: done", "a".repeat(101)])(
    "rejects malformed repo %j",
    (repo) => {
      expectError({ ...base, repo }, /repo must be a bare repo name/);
    },
  );

  describe("memory captures", () => {
    const memory = { ...base, capture_type: "memory", vault: "context", candidate_type: "preference" };

    it("accepts a memory capture with a v2 candidate_type in the context vault", () => {
      expect(parseCaptureInput(memory)).toEqual({
        ok: true,
        input: {
          title: "Ship the widget",
          body: "Needs a blue button.",
          capture_type: "memory",
          candidate_type: "preference",
          vault: "context",
        },
      });
    });

    it("requires candidate_type", () => {
      expectError({ ...memory, candidate_type: undefined }, /candidate_type is required for memory captures/);
    });

    it("rejects a candidate_type outside the v2 memory enum", () => {
      expectError({ ...memory, candidate_type: "feedback" }, /candidate_type must be one of fact, preference/);
    });

    it("rejects a memory capture bound for the cortex vault", () => {
      expectError({ ...memory, vault: "cortex" }, /memory captures must use vault context/);
      expectError({ ...memory, vault: undefined }, /memory captures must use vault context/);
    });

    it("rejects candidate_type on a non-memory capture", () => {
      expectError({ ...base, candidate_type: "fact" }, /candidate_type is only valid for memory captures/);
    });
  });
});
