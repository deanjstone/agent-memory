// A transient GitHub rejection of `git fetch origin main` (publickey denied with
// a valid key, DNS blips) must not fail a whole reconcile run (argus#1092):
// the 2026-11-04 20:47–22:07 AEDT window rejected 8 fetches minutes apart,
// interleaved with successes, on every ssh user of the machine.
import { describe, expect, it } from "vitest";
import { fetchWithRetry, isTransientFetchError } from "../../src/services/contextMirror.js";

const publickey = Object.assign(new Error("Command failed: git fetch -q origin main"), {
  stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
});
const dns = Object.assign(new Error("Command failed"), {
  stderr: "ssh: Could not resolve hostname github.com: Temporary failure in name resolution\n",
});
const missingRepo = Object.assign(new Error("Command failed"), {
  stderr: "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n",
});

describe("isTransientFetchError", () => {
  it("treats publickey denial and DNS failure as transient", () => {
    expect(isTransientFetchError(publickey)).toBe(true);
    expect(isTransientFetchError(dns)).toBe(true);
  });
  it("does not retry a missing repository or an unrelated failure", () => {
    expect(isTransientFetchError(missingRepo)).toBe(false);
    expect(isTransientFetchError(new Error("disk full"))).toBe(false);
  });
});

describe("fetchWithRetry", () => {
  it("retries a transient failure and succeeds, sleeping between attempts", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    await fetchWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw publickey;
      },
      { delaysMs: [10, 20, 30], sleep: async (ms) => void sleeps.push(ms) }
    );
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("throws the last error once the delays are exhausted", async () => {
    let calls = 0;
    await expect(
      fetchWithRetry(
        async () => {
          calls += 1;
          throw publickey;
        },
        { delaysMs: [1, 1], sleep: async () => undefined }
      )
    ).rejects.toBe(publickey);
    expect(calls).toBe(3);
  });

  it("throws a non-transient error immediately", async () => {
    let calls = 0;
    await expect(
      fetchWithRetry(
        async () => {
          calls += 1;
          throw missingRepo;
        },
        { delaysMs: [1, 1], sleep: async () => undefined }
      )
    ).rejects.toBe(missingRepo);
    expect(calls).toBe(1);
  });
});
