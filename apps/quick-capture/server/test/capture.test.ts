import { describe, it, expect } from "vitest";
import { buildCaptureFile } from "../src/capture.js";

describe("buildCaptureFile", () => {
  it("builds a filename and front matter for a minimal idea capture", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      { title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea", vault: "cortex" },
      now,
      1,
    );

    expect(result.filename).toBe("2026-07-13_capture-001_idea_general_ship-the-widget.md");
    expect(result.content).toBe(
      [
        "---",
        "type: Capture",
        'title: "Ship the widget"',
        "capture_type: idea",
        "source: quick-capture",
        "vault: cortex",
        "created: 2026-07-13T19:30:00+10:00",
        "status: new",
        "---",
        "",
        "Needs a blue button.",
        "",
      ].join("\n"),
    );
  });

  it("includes a repo: line when repo is provided, omits it otherwise, and folds repo into the filename", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const withRepo = buildCaptureFile(
      { title: "Fix crash", body: "Crashes on launch.", capture_type: "bug", vault: "cortex", repo: "budget" },
      now,
      2,
    );
    const withoutRepo = buildCaptureFile(
      { title: "Fix crash", body: "Crashes on launch.", capture_type: "bug", vault: "cortex" },
      now,
      3,
    );

    expect(withRepo.content).toContain("repo: budget");
    expect(withRepo.filename).toBe("2026-07-13_capture-002_bug_budget_fix-crash.md");

    expect(withoutRepo.content).not.toContain("repo:");
    expect(withoutRepo.filename).toBe("2026-07-13_capture-003_bug_general_fix-crash.md");
  });

  it("keeps hyphens inside the repo and title fields; underscores only separate fields", () => {
    const result = buildCaptureFile(
      { title: "Trial OSS listed", body: "...", capture_type: "task", vault: "context", repo: "sys-admin" },
      new Date("2026-07-29T01:21:42Z"),
      1,
    );

    expect(result.filename).toBe("2026-07-29_capture-001_task_sys-admin_trial-oss-listed.md");
  });

  it("includes a vault: line reflecting the chosen vault", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      { title: "Save this", body: "...", capture_type: "idea", vault: "context" },
      now,
      1,
    );

    expect(result.content).toContain("vault: context");
  });

  it("slugifies titles with punctuation and mixed case into a safe filename", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      { title: "Fix the Login/Logout Bug!! (urgent)", body: "...", capture_type: "bug", vault: "cortex" },
      now,
      1,
    );

    expect(result.filename).toBe(
      "2026-07-13_capture-001_bug_general_fix-the-login-logout-bug-urgent.md",
    );
  });

  it("pads the sequence number to three digits", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      { title: "Big day", body: "...", capture_type: "idea", vault: "cortex" },
      now,
      42,
    );

    expect(result.filename).toBe("2026-07-13_capture-042_idea_general_big-day.md");
  });

  it("escapes quotes and backslashes in the title so the front matter stays valid YAML", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      { title: 'Say "hi" to C:\\temp', body: "...", capture_type: "idea", vault: "cortex" },
      now,
      1,
    );

    expect(result.content).toContain('title: "Say \\"hi\\" to C:\\\\temp"');
  });

  it("writes candidate_type after capture_type for a memory capture", () => {
    const now = new Date("2026-07-13T09:30:00Z");

    const result = buildCaptureFile(
      {
        title: "Prefer pnpm",
        body: "Use pnpm.",
        capture_type: "memory",
        candidate_type: "preference",
        vault: "context",
        repo: "homelab",
      },
      now,
      4,
    );

    expect(result.filename).toBe("2026-07-13_capture-004_memory_homelab_prefer-pnpm.md");
    expect(result.content).toContain(
      ["capture_type: memory", "candidate_type: preference", "source: quick-capture", "vault: context"].join("\n"),
    );
  });
});
