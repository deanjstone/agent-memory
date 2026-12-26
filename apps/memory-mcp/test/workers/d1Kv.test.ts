// The D1-backed KV adapter the OAuth provider stores grants and tokens in
// (argus#701). The flows in oauth.test.ts exercise it end to end; these pin the
// edges those flows don't reach: expiry, list paging and literal prefixes.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createD1KvNamespace } from "../../src/oauth/d1Kv.js";

describe("createD1KvNamespace", () => {
  const kv = createD1KvNamespace(env.DB);

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM oauth_kv").run();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("round-trips text and json values", async () => {
    await kv.put("client:a", JSON.stringify({ id: "a" }));
    expect(await kv.get("client:a")).toBe('{"id":"a"}');
    expect(await kv.get("client:a", { type: "json" })).toEqual({ id: "a" });
    expect(await kv.get("client:missing")).toBeNull();
  });

  it("treats a row past its expirationTtl as absent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-19T00:00:00Z"));
    await kv.put("grant:owner:g1", "{}", { expirationTtl: 600 });
    expect(await kv.get("grant:owner:g1")).toBe("{}");

    vi.setSystemTime(new Date("2026-10-19T00:10:01Z"));
    expect(await kv.get("grant:owner:g1")).toBeNull();
    expect((await kv.list({ prefix: "grant:" })).keys).toEqual([]);
  });

  it("deletes a key", async () => {
    await kv.put("token:x", "v");
    await kv.delete("token:x");
    expect(await kv.get("token:x")).toBeNull();
  });

  it("matches a prefix literally, so _ and % are not wildcards", async () => {
    await kv.put("grant:a_b:1", "v");
    await kv.put("grant:aXb:1", "v");
    await kv.put("grant:a%:1", "v");
    const names = (await kv.list({ prefix: "grant:a_" })).keys.map((k) => k.name);
    expect(names).toEqual(["grant:a_b:1"]);
  });

  it("pages a list with a cursor and returns stored metadata", async () => {
    for (const id of ["1", "2", "3"]) await kv.put(`grant:owner:${id}`, "{}", { metadata: { clientId: `c${id}` } });

    const first = await kv.list({ prefix: "grant:owner:", limit: 2 });
    expect(first.keys.map((k) => k.name)).toEqual(["grant:owner:1", "grant:owner:2"]);
    expect(first.keys[0].metadata).toEqual({ clientId: "c1" });
    expect(first.list_complete).toBe(false);

    const cursor = first.list_complete ? undefined : first.cursor;
    const second = await kv.list({ prefix: "grant:owner:", limit: 2, cursor });
    expect(second.keys.map((k) => k.name)).toEqual(["grant:owner:3"]);
    expect(second.list_complete).toBe(true);
  });
});
