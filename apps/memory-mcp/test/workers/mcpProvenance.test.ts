// argus#377: a memory_remember through the Worker's /mcp tool surface is
// stamped with the Worker's own `source:` tag by the server — through the real
// route, against real (simulated) D1, so a worker.ts that forgot to pass its
// source would fail here rather than silently writing unlabelled rows.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";
import { MEMORY_SOURCE_WORKER_MCP } from "../../src/constants.js";

const TOKEN = "test-token";

function callTool(name: string, args: Record<string, unknown>) {
  return app.fetch(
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
}

async function storedTags(key: string): Promise<string[]> {
  const row = await env.DB.prepare("SELECT tags FROM memories WHERE key = ?").bind(key).first<{ tags: string }>();
  return row ? (JSON.parse(row.tags) as string[]) : [];
}

describe("Worker /mcp source: provenance", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM memories").run();
  });

  it("stamps the Worker's source tag on a memory_remember", async () => {
    const res = await callTool("memory_remember", { key: "fact_remote", content: "body", tags: ["homelab"] });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).toBeFalsy();
    expect(await storedTags("fact_remote")).toEqual(["homelab", MEMORY_SOURCE_WORKER_MCP]);
  });

  it("rejects a caller-supplied source: tag and writes nothing", async () => {
    const res = await callTool("memory_remember", { key: "fact_forged", content: "body", tags: ["source:claude-code"] });

    const body = (await res.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).toBe(true);
    expect(await storedTags("fact_forged")).toEqual([]);
  });
});
