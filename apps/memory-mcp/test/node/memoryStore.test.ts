// Seam tests for the runtime scripts' data layer. Nothing here touches the
// network, a live Worker, or Supabase — the Worker path runs against an
// injected fetch and the Supabase path against an injected client stub, the
// same approach #249 and #298 used (argus#252's Testing Decisions).
//
// The parity blocks are the load-bearing ones. scripts/memoryStore.ts cannot
// import src/services/{backendSelection,httpMemoryService}.ts (see its header:
// rootDir + deploy.sh's flat rsync), so these assert the two copies agree
// rather than trusting that they were kept in step by hand.
import { describe, expect, it, vi } from "vitest";
import {
  chooseMemoryBackend as chooseScriptBackend,
  createMemoryStore,
  MemoryStoreError,
  MEMORY_TYPE_VALUES as SCRIPT_MEMORY_TYPE_VALUES,
  type Memory,
} from "../../scripts/memoryStore.js";
import { MEMORY_TYPE_VALUES } from "../../src/constants.js";
import { selectMemoryService } from "../../src/services/backendSelection.js";
import { createHttpMemoryService } from "../../src/services/httpMemoryService.js";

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

const WORKER_ENV = {
  MEMORY_WORKER_URL: "https://memory.example.cc",
  MEMORY_WORKER_TOKEN: "test-token",
} as NodeJS.ProcessEnv;

function workerStore(responder: (call: Call) => { status?: number; body: unknown }) {
  const { calls, fetchImpl } = stubFetch(responder);
  const store = createMemoryStore(WORKER_ENV, { fetchImpl });
  if (!store) throw new Error("expected a configured store");
  return { calls, store };
}

describe("memoryStore's type list", () => {
  it("is src/constants.ts's MEMORY_TYPE_VALUES", () => {
    expect([...SCRIPT_MEMORY_TYPE_VALUES]).toEqual([...MEMORY_TYPE_VALUES]);
  });
});

describe("chooseMemoryBackend (scripts)", () => {
  it("selects the Worker only when both variables are set", () => {
    expect(chooseScriptBackend(WORKER_ENV)).toEqual({
      backend: "worker",
      baseUrl: "https://memory.example.cc",
      token: "test-token",
    });
  });

  it("falls back to Supabase when the Worker is half-configured", () => {
    const env = {
      MEMORY_WORKER_URL: "https://memory.example.cc",
      SUPABASE_URL: "https://db.example.co",
      SUPABASE_SERVICE_ROLE_KEY: "svc",
    } as NodeJS.ProcessEnv;
    expect(chooseScriptBackend(env).backend).toBe("supabase");
  });

  it("treats whitespace-only Worker settings as unset", () => {
    const env = {
      MEMORY_WORKER_URL: "  ",
      MEMORY_WORKER_TOKEN: "  ",
      SUPABASE_URL: "https://db.example.co",
      SUPABASE_SERVICE_ROLE_KEY: "svc",
    } as NodeJS.ProcessEnv;
    expect(chooseScriptBackend(env).backend).toBe("supabase");
  });

  it("prefers a local Supabase instance when one is configured", () => {
    const env = {
      SUPABASE_URL: "https://db.example.co",
      SUPABASE_SERVICE_ROLE_KEY: "svc",
      LOCAL_SUPABASE_URL: "http://127.0.0.1:54321",
      LOCAL_SUPABASE_SERVICE_ROLE_KEY: "local-svc",
    } as NodeJS.ProcessEnv;
    expect(chooseScriptBackend(env)).toEqual({
      backend: "supabase",
      url: "http://127.0.0.1:54321",
      key: "local-svc",
    });
  });

  it("reports `none` rather than throwing when nothing is configured", () => {
    expect(chooseScriptBackend({} as NodeJS.ProcessEnv)).toEqual({ backend: "none" });
    expect(createMemoryStore({} as NodeJS.ProcessEnv)).toBeNull();
  });

  // The safety-critical invariant of the whole cutover: the Worker is opt-in,
  // and only when BOTH variables are set. If these two copies of the rule ever
  // disagree, one class of client silently talks to a different backend.
  it("agrees with src/services/backendSelection.ts on when the Worker is used", async () => {
    const table: NodeJS.ProcessEnv[] = [
      {},
      { MEMORY_WORKER_URL: "https://memory.example.cc" },
      { MEMORY_WORKER_TOKEN: "test-token" },
      { MEMORY_WORKER_URL: "", MEMORY_WORKER_TOKEN: "test-token" },
      { MEMORY_WORKER_URL: "   ", MEMORY_WORKER_TOKEN: "   " },
      { MEMORY_WORKER_URL: "https://memory.example.cc/", MEMORY_WORKER_TOKEN: "t" },
      { MEMORY_WORKER_URL: "https://memory.example.cc", MEMORY_WORKER_TOKEN: "test-token" },
      {
        MEMORY_WORKER_URL: "https://memory.example.cc",
        MEMORY_WORKER_TOKEN: "test-token",
        SUPABASE_URL: "https://db.example.co",
        SUPABASE_SERVICE_ROLE_KEY: "svc",
      },
    ] as NodeJS.ProcessEnv[];

    // The stdio side hands back a service, not a label, so its choice is read
    // off the request it makes: a Worker selection calls the stub fetch with
    // the script side's URL and token; a Supabase selection never calls it.
    for (const env of table) {
      const script = chooseScriptBackend(env);
      const { calls, fetchImpl } = stubFetch(() => ({ body: [] }));
      const stdio = selectMemoryService(env as Record<string, string | undefined>, { fetchImpl });
      if (script.backend === "worker") {
        await stdio.service.getAllMemories(1);
        expect([env, calls[0]?.url]).toEqual([
          env,
          `${script.baseUrl.replace(/\/+$/, "")}/api/getAllMemories`,
        ]);
        expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
          `Bearer ${script.token}`
        );
      } else {
        expect([env, stdio.description]).toEqual([env, "Supabase"]);
      }
    }
  });
});

describe("memoryStore — Worker backend", () => {
  it("posts to /api/<op> with the bearer token", async () => {
    const { calls, store } = workerStore(() => ({ body: MEM }));
    await store.upsertMemory("test/key", "content", ["pattern"], "pattern");

    expect(store.backend).toBe("worker");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://memory.example.cc/api/upsertMemory");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({
      authorization: "Bearer test-token",
      "content-type": "application/json",
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "test/key",
      content: "content",
      tags: ["pattern"],
      type: "pattern",
    });
  });

  it("posts the compare-and-set repoint with the updated_at it was read at", async () => {
    const { calls, store } = workerStore(() => ({ body: MEM }));
    await store.repointMemoryContentIfUnchanged("test/key", "2026-12-01T00:00:00Z", "see [x](x.md)");
    expect(calls[0]!.url).toBe("https://memory.example.cc/api/repointMemoryContentIfUnchanged");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "test/key",
      expectedUpdatedAt: "2026-12-01T00:00:00Z",
      content: "see [x](x.md)",
    });
  });

  it("maps a 404 on the repoint to null — a row changed since it was read is not an error", async () => {
    const { store } = workerStore(() => ({ status: 404, body: { error: "Memory changed or absent: k" } }));
    await expect(store.repointMemoryContentIfUnchanged("k", "2026-12-01T00:00:00Z", "c")).resolves.toBeNull();
  });

  it("omits `type` entirely when the caller didn't supply one", async () => {
    const { calls, store } = workerStore(() => ({ body: MEM }));
    await store.upsertMemory("test/key", "content", ["pattern"]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      key: "test/key",
      content: "content",
      tags: ["pattern"],
    });
  });

  it("strips a trailing slash from the configured base URL", async () => {
    const { calls, fetchImpl } = stubFetch(() => ({ body: [] }));
    const store = createMemoryStore(
      { MEMORY_WORKER_URL: "https://memory.example.cc///", MEMORY_WORKER_TOKEN: "t" } as NodeJS.ProcessEnv,
      { fetchImpl }
    )!;
    await store.getAllMemories();
    expect(calls[0]!.url).toBe("https://memory.example.cc/api/getAllMemories");
  });

  it("maps a 404 on deleteMemory to null — an absent key is not an error", async () => {
    const { store } = workerStore(() => ({ status: 404, body: { error: "No memory found for key: gone" } }));
    await expect(store.deleteMemory("gone")).resolves.toBeNull();
  });

  it("surfaces the Worker's error text and status on a real failure", async () => {
    const { store } = workerStore(() => ({ status: 401, body: { error: "Unauthorized" } }));
    await expect(store.getAllMemories()).rejects.toMatchObject({
      name: "MemoryStoreError",
      status: 401,
      message: "Worker request getAllMemories failed with 401: Unauthorized",
    });
  });

  it("does not let a non-JSON error body mask the status", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
    const store = createMemoryStore(WORKER_ENV, { fetchImpl })!;

    await expect(store.getAllMemories()).rejects.toBeInstanceOf(MemoryStoreError);
    await expect(store.getAllMemories()).rejects.toMatchObject({ status: 502 });
  });

  it("sends the row limit only when one was given", async () => {
    const { calls, store } = workerStore(() => ({ body: [] }));
    await store.getAllMemories();
    await store.getAllMemories(1000);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({});
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ limit: 1000 });
  });

  // If these drift, the scripts and stdio would be talking to the same Worker
  // with different payloads — the failure mode this duplication risks.
  it("issues byte-identical requests to src/services/httpMemoryService.ts", async () => {
    const shapes: Array<(s: {
      upsertMemory: (k: string, c: string, t: string[], ty?: "pattern") => Promise<unknown>;
      deleteMemory: (k: string) => Promise<unknown>;
      getAllMemories: (l?: number) => Promise<unknown>;
      getTombstonedMemories: (since: string | null, l?: number) => Promise<unknown>;
    }) => Promise<unknown>> = [
      (s) => s.upsertMemory("test/key", "content", ["pattern"], "pattern"),
      (s) => s.upsertMemory("test/key", "content", []),
      (s) => s.deleteMemory("test/key"),
      (s) => s.getAllMemories(),
      (s) => s.getAllMemories(1000),
      (s) => s.getTombstonedMemories(null),
      (s) => s.getTombstonedMemories("2026-10-17T00:00:00Z", 5000),
    ];

    for (const exercise of shapes) {
      const scriptSide = stubFetch(() => ({ body: MEM }));
      const stdioSide = stubFetch(() => ({ body: MEM }));

      await exercise(createMemoryStore(WORKER_ENV, { fetchImpl: scriptSide.fetchImpl })!);
      await exercise(
        createHttpMemoryService({
          baseUrl: "https://memory.example.cc",
          token: "test-token",
          fetchImpl: stdioSide.fetchImpl,
        })
      );

      // The abort signal is how stdio bounds the wait (memory-mcp#23), not part of the request.
      const withoutSignal = stdioSide.calls.map(({ init, ...call }) => {
        const { signal, ...rest } = init;
        expect(signal).toBeInstanceOf(AbortSignal);
        return { ...call, init: rest };
      });
      expect(scriptSide.calls).toEqual(withoutSignal);
    }
  });
});

// A thin stand-in for postgrest-js's builder: every method returns `this`, and
// the terminal call resolves. Enough to pin the query shape (soft-delete
// filter, ordering, limit) without a live database.
function supabaseStub(result: { data?: unknown; error?: { message: string } | null }) {
  const ops: Array<{ method: string; args: unknown[] }> = [];
  const builder: Record<string, unknown> = {};
  const record = (method: string) => (...args: unknown[]) => {
    ops.push({ method, args });
    return builder;
  };
  for (const m of ["from", "select", "is", "not", "gte", "eq", "order", "limit", "upsert", "update"]) {
    builder[m] = record(m);
  }
  builder.single = () => {
    ops.push({ method: "single", args: [] });
    return Promise.resolve(result);
  };
  builder.maybeSingle = () => {
    ops.push({ method: "maybeSingle", args: [] });
    return Promise.resolve(result);
  };
  builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return { ops, client: builder as never };
}

describe("memoryStore — Supabase backend", () => {
  const SUPABASE_ENV = {
    SUPABASE_URL: "https://db.example.co",
    SUPABASE_SERVICE_ROLE_KEY: "svc",
  } as NodeJS.ProcessEnv;

  it("is what an unconfigured environment selects — the cutover is opt-in", () => {
    const { client } = supabaseStub({ data: [], error: null });
    expect(createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!.backend).toBe("supabase");
  });

  it("reads only live rows, ordered and capped, for getAllMemories", async () => {
    const { ops, client } = supabaseStub({ data: [MEM], error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await expect(store.getAllMemories(1000)).resolves.toEqual([MEM]);
    expect(ops.map((o) => o.method)).toEqual(["from", "select", "is", "order", "order", "limit"]);
    expect(ops[0]!.args).toEqual(["memories"]);
    expect(ops[2]!.args).toEqual(["deleted_at", null]);
    expect(ops[5]!.args).toEqual([1000]);
  });

  it("reads only soft-deleted rows, oldest first, for getTombstonedMemories", async () => {
    const tomb = { key: "k", type: "fact", deleted_at: "2026-10-17T00:00:00Z", content_hash: null };
    const { ops, client } = supabaseStub({ data: [tomb], error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await expect(store.getTombstonedMemories(null, 5000)).resolves.toEqual([tomb]);
    expect(ops.map((o) => o.method)).toEqual(["from", "select", "not", "order", "limit"]);
    expect(ops[2]!.args).toEqual(["deleted_at", "is", null]);
    expect(ops[3]!.args).toEqual(["deleted_at", { ascending: true }]);
    expect(ops[4]!.args).toEqual([5000]);
  });

  it("normalises the key and resurrects a soft-deleted row on upsert", async () => {
    const { ops, client } = supabaseStub({ data: MEM, error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await store.upsertMemory("Example-Theme-One/Git", "body", ["fact"], "fact");

    expect(ops[1]!.args[0]).toEqual({
      key: "example-theme-one/git",
      content: "body",
      tags: ["fact"],
      deleted_at: null,
      type: "fact",
    });
  });

  it("leaves `type` untouched when the caller didn't supply one", async () => {
    const { ops, client } = supabaseStub({ data: MEM, error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await store.upsertMemory("k", "body", ["fact"]);

    expect(ops[1]!.args[0]).not.toHaveProperty("type");
  });

  it("soft-deletes rather than removing the row", async () => {
    const { ops, client } = supabaseStub({ data: { key: "k", type: null }, error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await expect(store.deleteMemory("K")).resolves.toEqual({ key: "k", type: null });
    const update = ops.find((o) => o.method === "update")!;
    expect(Object.keys(update.args[0] as object)).toEqual(["deleted_at"]);
    expect(ops.find((o) => o.method === "eq")!.args).toEqual(["key", "k"]);
    expect(ops.some((o) => o.method === "delete")).toBe(false);
  });

  it("refuses the link repoint: it needs the Worker's compare-and-set", async () => {
    const { client } = supabaseStub({ data: [], error: null });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;
    await expect(store.repointMemoryContentIfUnchanged("k", "2026-12-01T00:00:00Z", "c")).rejects.toThrow(/MEMORY_WORKER_URL/);
  });

  it("throws with the key in the message when Supabase reports an error", async () => {
    const { client } = supabaseStub({ data: null, error: { message: "boom" } });
    const store = createMemoryStore(SUPABASE_ENV, { supabaseClient: client })!;

    await expect(store.upsertMemory("k", "c", [])).rejects.toThrow('upsert failed for key "k": boom');
  });
});

describe("the flip is not on", () => {
  // A guard, not a tautology: if anyone ever adds a default Worker URL or a
  // "use the worker when Supabase is absent" fallback, this fails.
  it("an environment with only Supabase credentials never selects the Worker", () => {
    const env = {
      SUPABASE_URL: "https://db.example.co",
      SUPABASE_SERVICE_ROLE_KEY: "svc",
      OLLAMA_HOST: "http://localhost:11434",
    } as NodeJS.ProcessEnv;

    expect(chooseScriptBackend(env).backend).toBe("supabase");
    expect(selectMemoryService(env as Record<string, string | undefined>).description).toBe("Supabase");
  });

  it("does not read MEMORY_WORKER_* from the ambient process environment", () => {
    const spy = vi.spyOn(process, "env", "get");
    chooseScriptBackend({ SUPABASE_URL: "u", SUPABASE_SERVICE_ROLE_KEY: "k" } as NodeJS.ProcessEnv);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
