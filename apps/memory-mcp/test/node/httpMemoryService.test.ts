// Unit tests for the stdio -> Worker data-plane client. Uses an injected fetch
// so nothing here touches the network or a live Worker (spec argus#252's
// Testing Decisions: "test the client's request/response handling against a
// mocked HTTP endpoint, not a live Worker").
import { describe, expect, it } from "vitest";
import { createHttpMemoryService } from "../../src/services/httpMemoryService.js";
import type { Memory } from "../../src/types.js";

const MEM: Memory = {
  id: "11111111-1111-4111-8111-111111111111",
  key: "test/key",
  content: "content",
  tags: ["pattern"],
  type: "pattern",
  created_at: "2026-08-17T00:00:00Z",
  updated_at: "2026-08-17T00:00:00Z",
};

type Call = { url: string; init: RequestInit };

function stubFetch(responder: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const { status = 200, body } = responder(call);
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

function svc(responder: (call: Call) => { status?: number; body: unknown }) {
  const { calls, fetchImpl } = stubFetch(responder);
  return {
    calls,
    service: createHttpMemoryService({
      baseUrl: "https://memory.example.cc",
      token: "test-token",
      fetchImpl,
    }),
  };
}

describe("httpMemoryService", () => {
  it("sends the bearer token and posts JSON to the named operation", async () => {
    const { calls, service } = svc(() => ({ body: MEM }));
    await service.upsertMemory("test/key", "content", ["pattern"], "pattern");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://memory.example.cc/api/upsertMemory");
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-token");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "test/key",
      content: "content",
      tags: ["pattern"],
      type: "pattern",
    });
  });

  it("trims a trailing slash off baseUrl rather than producing a double slash", async () => {
    const { calls, fetchImpl } = stubFetch(() => ({ body: MEM }));
    const service = createHttpMemoryService({
      baseUrl: "https://memory.example.cc/",
      token: "t",
      fetchImpl,
    });
    await service.getMemoryByKey("k");
    expect(calls[0]!.url).toBe("https://memory.example.cc/api/getMemoryByKey");
  });

  it("round-trips every MemoryService method through its own endpoint", async () => {
    const bodies: Record<string, unknown> = {
      "/api/upsertMemory": MEM,
      "/api/stampSourceIfUnchanged": MEM,
      "/api/repointMemoryContentIfUnchanged": MEM,
      "/api/getMemoryByKey": MEM,
      "/api/searchMemories": [{ ...MEM, rank: 0.5 }],
      "/api/listMemories": [MEM],
      "/api/deleteMemory": { key: "test/key", type: "pattern" },
      "/api/getAllMemories": [MEM, MEM],
    };
    const { calls, service } = svc((c) => ({ body: bodies[new URL(c.url).pathname] }));

    expect(await service.upsertMemory("k", "c", [])).toEqual(MEM);
    expect(await service.stampSourceIfUnchanged("k", "2026-08-17T00:00:00Z", ["source:unknown"])).toEqual(MEM);
    expect(await service.repointMemoryContentIfUnchanged("k", "2026-08-17T00:00:00Z", "c")).toEqual(MEM);
    expect(await service.getMemoryByKey("k")).toEqual(MEM);
    expect(await service.searchMemories("q", 5)).toEqual([{ ...MEM, rank: 0.5 }]);
    expect(await service.listMemories("pattern", 5)).toEqual([MEM]);
    expect(await service.deleteMemory("k")).toEqual({ key: "test/key", type: "pattern" });
    expect(await service.getAllMemories(1000)).toHaveLength(2);

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(Object.keys(bodies));
  });

  // getAllMemories is why this client exists rather than reusing the MCP tool
  // surface: memory_list caps at MAX_SEARCH_LIMIT (50), and memory_forget
  // returns no structured payload at all, so neither could serve MemoryService.
  it("passes a limit above the MCP tool cap through to getAllMemories", async () => {
    const { calls, service } = svc(() => ({ body: [] }));
    await service.getAllMemories(1000);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ limit: 1000 });
  });

  it("maps 404 to null for lookups rather than throwing", async () => {
    const { service } = svc(() => ({ status: 404, body: { error: "not found" } }));
    expect(await service.getMemoryByKey("missing")).toBeNull();
    expect(await service.deleteMemory("missing")).toBeNull();
    expect(await service.stampSourceIfUnchanged("k", "2026-08-17T00:00:00Z", ["source:unknown"])).toBeNull();
    expect(await service.repointMemoryContentIfUnchanged("k", "2026-08-17T00:00:00Z", "c")).toBeNull();
  });

  it("sends the compare-and-set body for a repoint: the key, the updated_at it was read at and the new content", async () => {
    const { calls, service } = svc(() => ({ body: MEM }));
    await service.repointMemoryContentIfUnchanged("test/key", "2026-08-17T00:00:00Z", "see [x](x.md)");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "test/key",
      expectedUpdatedAt: "2026-08-17T00:00:00Z",
      content: "see [x](x.md)",
    });
  });

  it("throws with status and server message on a non-2xx that isn't 404", async () => {
    const { service } = svc(() => ({ status: 401, body: { error: "Unauthorized" } }));
    await expect(service.getMemoryByKey("k")).rejects.toThrow(/401.*Unauthorized/);
  });

  it("throws a useful error when the body isn't JSON", async () => {
    const fetchImpl = (async () =>
      new Response("<html>gateway error</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      })) as typeof fetch;
    const service = createHttpMemoryService({
      baseUrl: "https://memory.example.cc",
      token: "t",
      fetchImpl,
    });
    await expect(service.searchMemories("q")).rejects.toThrow(/502/);
  });

  it("omits an undefined type rather than sending null", async () => {
    const { calls, service } = svc(() => ({ body: MEM }));
    await service.upsertMemory("k", "c", ["a"]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "k",
      content: "c",
      tags: ["a"],
    });
  });

  // argus#268. Snake_case on the wire, matching the column and the row shape
  // the Worker sends back — the camelCase argument name stops at this boundary.
  it("sends applies_to in the column's snake_case when supplied", async () => {
    const { calls, service } = svc(() => ({ body: MEM }));
    await service.upsertMemory("k", "c", ["a"], "pattern", ["argus", "wsl2"]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "k",
      content: "c",
      tags: ["a"],
      type: "pattern",
      applies_to: ["argus", "wsl2"],
    });
  });

  // Omission is how "leave the stored scopes alone" crosses the wire; an
  // explicit null would read as "clear them" at the far end.
  it("omits applies_to entirely rather than sending null", async () => {
    const { calls, service } = svc(() => ({ body: MEM }));
    await service.upsertMemory("k", "c", ["a"], "pattern");
    expect(JSON.parse(calls[0]!.init.body as string)).not.toHaveProperty("applies_to");
  });
});

describe("httpMemoryService timeout (memory-mcp#23)", () => {
  // A Worker that accepts the request and never answers: without a bound, memory_remember
  // goes silent until the caller gives up.
  const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;

  it("answers with an error naming the operation instead of waiting forever", async () => {
    const service = createHttpMemoryService({
      baseUrl: "https://memory.example.cc",
      token: "test-token",
      fetchImpl: hangingFetch,
      timeoutMs: 100,
    });

    const failure = await service.upsertMemory("test/key", "content", ["pattern"]).catch((err) => err);

    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/Worker request upsertMemory timed out after 0\.1s/);
  });
});
