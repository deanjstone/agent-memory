import { describe, expect, it } from "vitest";
import { REAUTH_ISSUE_TITLE, ensureReauthIssue, type Gh } from "../../src/daily/reauth-issue";

type Call = { args: string[]; body?: string };

// A fake `gh` that holds the repo's issues in memory and records every call.
function fakeGh(
  issues: Array<{ number: number; title: string; labels: string[] }>,
  repoLabels: string[] = ["type:chore", "chore", "needs:owner", "mode:hitl", "wave:later"],
) {
  const calls: Call[] = [];
  const gh: Gh = async (args, body) => {
    calls.push({ args, body });
    if (args[0] === "label" && args[1] === "list") {
      return JSON.stringify(repoLabels.map((name) => ({ name })));
    }
    if (args[0] === "issue" && args[1] === "list") {
      return JSON.stringify(issues.map((issue) => ({ ...issue, labels: issue.labels.map((name) => ({ name })) })));
    }
    if (args[0] === "issue" && args[1] === "create") {
      issues.push({ number: 900 + issues.length, title: REAUTH_ISSUE_TITLE, labels: ["needs:owner"] });
      return `https://github.com/deanjstone/argus/issues/${900 + issues.length - 1}\n`;
    }
    return "";
  };
  return { gh, calls, issues };
}

const creates = (calls: Call[]) => calls.filter((c) => c.args[1] === "create");
const labelsOf = (call: Call) => call.args.flatMap((arg, i) => (arg === "--label" ? [call.args[i + 1]] : []));
const edits = (calls: Call[]) => calls.filter((c) => c.args[1] === "edit");

describe("ensureReauthIssue", () => {
  it("lists open issues first, then files one when none exists", async () => {
    const { gh, calls } = fakeGh([{ number: 5, title: "Something else", labels: ["needs:owner"] }]);
    const result = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "BookmarksAuthError: redirected to login" });

    expect(result.action).toBe("created");
    expect(calls[0].args.slice(0, 2)).toEqual(["issue", "list"]);
    expect(calls[0].args).toContain("--state");
    expect(calls[0].args[calls[0].args.indexOf("--state") + 1]).toBe("open");
    expect(creates(calls)).toHaveLength(1);
  });

  it("files it titled exactly, labelled needs:owner, mode:hitl and wave:later, with the re-auth steps", async () => {
    const { gh, calls } = fakeGh([]);
    await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "session expired" });
    const [create] = creates(calls);

    expect(create.args[create.args.indexOf("--title") + 1]).toBe("Re-auth the agent X account");
    const labels = create.args.flatMap((arg, i) => (arg === "--label" ? [create.args[i + 1]] : []));
    expect(labels).toEqual(expect.arrayContaining(["needs:owner", "mode:hitl", "wave:later"]));
    expect(create.args).toContain("--body-file");
    expect(create.body).toContain("import-cookies --from-t3-profile");
    expect(create.body).toContain("session expired");
  });

  it("files a body with no Mode: or Wave: line, and posts the wave reason as the first comment", async () => {
    const { gh, calls } = fakeGh([]);
    await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x" });
    const [create] = creates(calls);
    const comments = calls.filter((c) => c.args[0] === "issue" && c.args[1] === "comment");

    expect(create.body).not.toMatch(/^(Mode|Wave):/m);
    expect(comments).toHaveLength(1);
    expect(comments[0].args).toEqual(expect.arrayContaining(["https://github.com/deanjstone/argus/issues/900", "--repo", "deanjstone/x-mcp"]));
    expect(comments[0].body).toMatch(/wave:later/);
    expect(calls.indexOf(comments[0])).toBeGreaterThan(calls.indexOf(create));
  });

  it("names the account email it was given, so no mailbox is written into the source", async () => {
    const { gh, calls } = fakeGh([]);
    await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x", address: "agent@example.org" });

    expect(creates(calls)[0].body).toContain("(`agent@example.org`)");
  });

  it("points at X_MCP_REAUTH_ADDRESS when no address is set, never a made-up mailbox", async () => {
    const { gh, calls } = fakeGh([]);
    await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x" });

    const body = creates(calls)[0].body ?? "";
    expect(body).toContain("X_MCP_REAUTH_ADDRESS");
    expect(body).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
  });

  it("files it under type:chore when the repo has that label", async () => {
    const { gh, calls } = fakeGh([]);
    await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x" });
    const [create] = creates(calls);

    expect(labelsOf(create)).toEqual(["needs:owner", "mode:hitl", "wave:later", "type:chore"]);
    const labelList = calls.find((c) => c.args[0] === "label");
    expect(labelList?.args).toEqual(expect.arrayContaining(["--repo", "deanjstone/x-mcp"]));
    expect(calls.indexOf(labelList as Call)).toBeLessThan(calls.indexOf(create));
  });

  it("falls back to the old chore label while the repo has no type: family, so gh creates no off-palette label", async () => {
    const { gh, calls } = fakeGh([], ["chore", "needs:owner", "mode:hitl", "wave:later"]);
    await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x" });

    expect(labelsOf(creates(calls)[0])).toEqual(["needs:owner", "mode:hitl", "wave:later", "chore"]);
  });

  it("still files the issue, without a type label, when the repo has neither name", async () => {
    const { gh, calls } = fakeGh([], ["needs:owner", "mode:hitl", "wave:later"]);
    const result = await ensureReauthIssue({ gh, repo: "deanjstone/x-mcp", detail: "x" });

    expect(result.action).toBe("created");
    expect(labelsOf(creates(calls)[0])).toEqual(["needs:owner", "mode:hitl", "wave:later"]);
  });

  it("files nothing when the open issue already exists, however many runs hit expiry", async () => {
    const { gh, calls, issues } = fakeGh([{ number: 7, title: REAUTH_ISSUE_TITLE, labels: ["needs:owner", "mode:hitl"] }]);

    const first = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });
    const second = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });

    expect(first).toEqual({ action: "exists", number: 7 });
    expect(second).toEqual({ action: "exists", number: 7 });
    expect(creates(calls)).toHaveLength(0);
    expect(edits(calls)).toHaveLength(0);
    expect(issues).toHaveLength(1);
  });

  it("creates it once across two runs on an empty tracker", async () => {
    const { gh, calls, issues } = fakeGh([]);
    const first = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });
    const second = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });

    expect(first.action).toBe("created");
    expect(second.action).toBe("exists");
    expect(creates(calls)).toHaveLength(1);
    expect(issues).toHaveLength(1);
  });

  it("matches the title exactly, not as a substring of another issue", async () => {
    const { gh, calls } = fakeGh([{ number: 3, title: "Re-auth the agent X account (old notes)", labels: ["needs:owner"] }]);
    const result = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });
    expect(result.action).toBe("created");
    expect(creates(calls)).toHaveLength(1);
  });

  it("adds needs:owner to an existing open issue that lost the label", async () => {
    const { gh, calls } = fakeGh([{ number: 7, title: REAUTH_ISSUE_TITLE, labels: ["mode:hitl"] }]);
    const result = await ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" });

    expect(result).toEqual({ action: "relabelled", number: 7 });
    expect(creates(calls)).toHaveLength(0);
    expect(edits(calls)).toHaveLength(1);
    expect(edits(calls)[0].args).toEqual(expect.arrayContaining(["7", "--add-label", "needs:owner"]));
  });

  it("does not file a duplicate when gh cannot list: the error surfaces", async () => {
    const calls: Call[] = [];
    const gh: Gh = async (args, body) => {
      calls.push({ args, body });
      throw new Error("gh: not logged in");
    };
    await expect(ensureReauthIssue({ gh, repo: "deanjstone/argus", detail: "x" })).rejects.toThrow("not logged in");
    expect(creates(calls)).toHaveLength(0);
  });
});

describe("createGh", () => {
  it("pipes the body to stdin as `--body-file -` and returns stdout", async () => {
    const { createGh } = await import("../../src/daily/reauth-issue");
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "x-daily-gh-"));
    try {
      const fake = join(dir, "gh");
      writeFileSync(fake, '#!/bin/sh\nprintf "args:%s\\n" "$*"\ncat\n');
      chmodSync(fake, 0o755);
      const out = await createGh(fake)(["issue", "create", "--body-file"], "hello body");
      expect(out).toContain("args:issue create --body-file -");
      expect(out).toContain("hello body");
      const failing = join(dir, "gh-fail");
      writeFileSync(failing, "#!/bin/sh\necho nope >&2\nexit 4\n");
      chmodSync(failing, 0o755);
      await expect(createGh(failing)(["issue", "list"])).rejects.toThrow(/exited 4: nope/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
