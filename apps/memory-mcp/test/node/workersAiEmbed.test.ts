// argus#1056: Workers AI embeddings optionally route through AI Gateway. The
// gateway id is a config value; with it unset the Worker calls Workers AI
// exactly as before, so a missing or not-yet-created gateway cannot break it.
import { describe, expect, it, vi } from "vitest";
import { createWorkersAiEmbedClient } from "../../src/services/embedding.js";

function fakeAi() {
  const run = vi.fn(async (_model: string, _input: unknown, _options?: unknown) => ({
    data: [[0.1, 0.2]],
  }));
  return { ai: { run }, run };
}

describe("createWorkersAiEmbedClient gateway routing", () => {
  it("passes no gateway option when no gateway id is configured", async () => {
    const { ai, run } = fakeAi();
    await createWorkersAiEmbedClient(ai).document("hello");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]).toEqual(["@cf/baai/bge-base-en-v1.5", { text: ["hello"] }, undefined]);
  });

  it("treats a blank gateway id as unset", async () => {
    const { ai, run } = fakeAi();
    await createWorkersAiEmbedClient(ai, { gatewayId: "  " }).query("hello");
    expect(run.mock.calls[0]?.[2]).toBeUndefined();
  });

  it("routes through the gateway with a cache TTL and app metadata when configured", async () => {
    const { ai, run } = fakeAi();
    const vector = await createWorkersAiEmbedClient(ai, { gatewayId: "argus-ai" }).document("hello");
    expect(vector).toEqual([0.1, 0.2]);
    expect(run.mock.calls[0]?.[2]).toEqual({
      gateway: { id: "argus-ai", cacheTtl: 2_592_000, metadata: { app: "memory-mcp" } },
    });
  });

  it("applies the same gateway to query embeddings", async () => {
    const { ai, run } = fakeAi();
    await createWorkersAiEmbedClient(ai, { gatewayId: "argus-ai" }).query("hello");
    expect(run.mock.calls[0]?.[2]).toMatchObject({ gateway: { id: "argus-ai" } });
  });
});
