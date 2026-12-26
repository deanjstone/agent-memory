// memory-mcp#20: the stdio -> Worker client for the recall log.
import { describe, expect, it } from "vitest";
import { createHttpMemoryService } from "../../src/services/httpMemoryService.js";

function svc(body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, service: createHttpMemoryService({ baseUrl: "https://memory.example.cc", token: "t", fetchImpl }) };
}

describe("httpMemoryService recall log", () => {
  it("posts events to /api/logRecallEvents", async () => {
    const { calls, service } = svc({ logged: 1 });
    await service.logRecallEvents([{ memory_key: "k", session_id: "s", kind: "recall" }]);
    expect(calls[0].url).toBe("https://memory.example.cc/api/logRecallEvents");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ events: [{ memory_key: "k", session_id: "s", kind: "recall" }] });
  });

  it("posts the query to /api/recallEvents and returns the usage rows", async () => {
    const usage = [{ memory_key: "k", session_id: "s", count: 2, first_at: "a", last_at: "b", kinds: ["recall"] }];
    const { calls, service } = svc({ usage });
    expect(await service.queryRecallEvents({ memory_key: "k" })).toEqual(usage);
    expect(calls[0].url).toBe("https://memory.example.cc/api/recallEvents");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ memory_key: "k" });
  });
});
