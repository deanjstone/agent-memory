// memory-mcp#20: the first-prompt hook logs the memories it lists, through the Worker's
// /api/logRecallEvents. The hook is a plain .mjs, so the logging lives in scripts/recall-log.mjs,
// which this imports directly.
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs with no type declarations
import { postRecallEvents } from "../../scripts/recall-log.mjs";

type Call = { url: string; init: RequestInit };
function stubFetch(status = 200) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response("{}", { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ENV = { MEMORY_WORKER_URL: "https://memory.example.cc/", MEMORY_WORKER_TOKEN: "tok" };

describe("recall-log.mjs postRecallEvents", () => {
  it("posts one first_prompt_list event per key with the session id and bearer token", async () => {
    const { calls, fetchImpl } = stubFetch();
    const result = await postRecallEvents({ env: ENV, sessionId: "sess", keys: ["a", "b"], kind: "first_prompt_list", fetchImpl });
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://memory.example.cc/api/logRecallEvents");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      events: [
        { memory_key: "a", session_id: "sess", kind: "first_prompt_list" },
        { memory_key: "b", session_id: "sess", kind: "first_prompt_list" },
      ],
    });
  });

  it("does nothing without a Worker URL and token, or without keys", async () => {
    const { calls, fetchImpl } = stubFetch();
    for (const env of [{}, { MEMORY_WORKER_URL: "https://x" }, { MEMORY_WORKER_TOKEN: "t" }]) {
      expect((await postRecallEvents({ env, sessionId: "s", keys: ["a"], kind: "first_prompt_list", fetchImpl })).ok).toBe(false);
    }
    expect((await postRecallEvents({ env: ENV, sessionId: "s", keys: [], kind: "first_prompt_list", fetchImpl })).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reports a failure instead of throwing, so the hook never blocks a prompt", async () => {
    const { fetchImpl } = stubFetch(503);
    expect((await postRecallEvents({ env: ENV, sessionId: "s", keys: ["a"], kind: "first_prompt_list", fetchImpl })).ok).toBe(false);
    const boom = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const result = await postRecallEvents({ env: ENV, sessionId: "s", keys: ["a"], kind: "first_prompt_list", fetchImpl: boom });
    expect(result.ok).toBe(false);
  });
});
