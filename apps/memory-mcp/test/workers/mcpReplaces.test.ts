// memory-mcp#8 on the Worker transport: the same refusal as stdio, through the
// real /mcp route against simulated D1 (topics persisted by the data layer, a
// search with no vector bindings falling back to full text).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";

const TOKEN = "test-token";

async function callTool(name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("https://memory.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN }),
    createExecutionContext()
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { isError: body.result.isError === true, text: body.result.content[0].text };
}

async function count(key: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE key = ?").bind(key).first<{ n: number }>();
  return row?.n ?? 0;
}

describe("Worker /mcp replaces on a new preference (memory-mcp#8)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM memories").run();
  });

  it("refuses, then accepts `none` and a named predecessor", async () => {
    const first = await callTool("memory_remember", {
      key: "preference_sample_ssh",
      content: "Reach the homelab over Tailscale SSH.",
      type: "preference",
      topic: "homelab",
    });
    expect(first.isError).toBe(false);

    const refused = await callTool("memory_remember", {
      key: "preference_sample_ports",
      content: "Never open public ports on the homelab.",
      type: "preference",
      topic: "homelab",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("preference_sample_ssh");
    expect(refused.text).toContain("Reach the homelab over Tailscale SSH.");
    expect(await count("preference_sample_ports")).toBe(0);

    const none = await callTool("memory_remember", {
      key: "preference_sample_ports",
      content: "Never open public ports on the homelab.",
      type: "preference",
      topic: "homelab",
      replaces: "none",
    });
    expect(none.isError).toBe(false);

    const named = await callTool("memory_remember", {
      key: "preference_sample_access",
      content: "Homelab access is Tailscale only.",
      type: "preference",
      topic: "homelab",
      replaces: ["preference_sample_ssh", "preference_sample_ports"],
    });
    expect(named.isError).toBe(false);
    expect(named.text).toContain("preference_sample_ssh");
  });

  it("writes a new preference on an unrelated topic with no `replaces`", async () => {
    await callTool("memory_remember", { key: "preference_a", content: "Rule A.", type: "preference", topic: "homelab" });

    const other = await callTool("memory_remember", { key: "preference_b", content: "Rule B.", type: "preference", topic: "wsl2" });

    expect(other.isError).toBe(false);
  });
});
