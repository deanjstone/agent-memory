// The stdio server must keep using Supabase until cutover explicitly opts in.
// Getting this backwards would repoint every live Claude Code session at a
// Worker whose D1 database is still empty, so the default is worth pinning.
//
// Tested through the service it hands back: a Worker selection is proven by the
// request it makes, not by a label the caller would have to branch on.
import { describe, expect, it } from "vitest";
import { selectMemoryService } from "../../src/services/backendSelection.js";
import * as supabaseMemoryService from "../../src/services/supabase.js";

type Call = { url: string; init: RequestInit };

function stubFetch() {
  const calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

describe("selectMemoryService", () => {
  it("defaults to the Supabase service when nothing is configured", () => {
    const selected = selectMemoryService({});
    expect(selected.service.getAllMemories).toBe(supabaseMemoryService.getAllMemories);
    expect(selected.description).toBe("Supabase");
  });

  it("returns a Worker-backed service only when BOTH url and token are present", async () => {
    const { calls, fetchImpl } = stubFetch();
    const selected = selectMemoryService(
      { MEMORY_WORKER_URL: " https://m.example/ ", MEMORY_WORKER_TOKEN: " t " },
      { fetchImpl }
    );

    await selected.service.getAllMemories(5);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://m.example/api/getAllMemories");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer t");
    expect(selected.description).toBe("Worker at https://m.example/");
  });

  it.each([
    ["url without token", { MEMORY_WORKER_URL: "https://m.example" }],
    ["token without url", { MEMORY_WORKER_TOKEN: "t" }],
    ["empty url", { MEMORY_WORKER_URL: "", MEMORY_WORKER_TOKEN: "t" }],
    ["empty token", { MEMORY_WORKER_URL: "https://m.example", MEMORY_WORKER_TOKEN: "" }],
    ["whitespace token", { MEMORY_WORKER_URL: "https://m.example", MEMORY_WORKER_TOKEN: "   " }],
  ])("falls back to Supabase on a half-configured worker (%s)", async (_label, env) => {
    // Half-configured must NOT silently become an unauthenticated worker call,
    // and must not fail startup either — it falls back to the working default.
    const { calls, fetchImpl } = stubFetch();
    const selected = selectMemoryService(env, { fetchImpl });
    expect(selected.service.getAllMemories).toBe(supabaseMemoryService.getAllMemories);
    expect(selected.description).toBe("Supabase");
    expect(calls).toHaveLength(0);
  });

  it("ignores unrelated env vars", () => {
    expect(selectMemoryService({ SUPABASE_URL: "x", HOME: "/home/x" }).description).toBe("Supabase");
  });
});
