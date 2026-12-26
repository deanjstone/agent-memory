// memory-mcp#119: remote /mcp callers pass session id via X-Session-Id or
// Mcp-Session-Id header (or the session_id tool argument), and source_issue as
// a GitHub URL/shorthand. Unknown sources are recorded as unknown.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";

const TOKEN = "test-token";

function callRemember(args: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  return app.fetch(
    new Request("https://memory.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_remember", arguments: args },
      }),
    }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN }),
    createExecutionContext()
  );
}

async function storedContent(key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT content FROM memories WHERE key = ?").bind(key).first<{ content: string }>();
  return row?.content ?? null;
}

describe("Worker /mcp memory_remember links (memory-mcp#119)", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM memories").run();
  });

  it("reads session id from X-Session-Id header and records source_issue URL", async () => {
    const res = await callRemember(
      {
        key: "fact/remote-header",
        type: "fact",
        content: "Saved from remote client.",
        source_issue: "https://github.com/deanjstone/agent-memory/pull/143",
      },
      { "x-session-id": "remote-sess-99" }
    );

    expect(res.status).toBe(200);
    const content = await storedContent("fact/remote-header");
    expect(content).toContain("- Session: `remote-sess-99` (unmirrored)");
    expect(content).toContain("- Issue/PR: [deanjstone/agent-memory#143](https://github.com/deanjstone/agent-memory/pull/143)");
  });

  it("falls back to Mcp-Session-Id header and lets explicit session_id override it", async () => {
    await callRemember(
      { key: "fact/mcp-header", type: "fact", content: "Via Mcp-Session-Id." },
      { "mcp-session-id": "mcp-sess-7" }
    );
    expect(await storedContent("fact/mcp-header")).toContain("- Session: `mcp-sess-7` (unmirrored)");

    await callRemember(
      { key: "fact/explicit-sess", type: "fact", content: "Explicit wins.", session_id: "explicit-42" },
      { "x-session-id": "header-ignored" }
    );
    expect(await storedContent("fact/explicit-sess")).toContain("- Session: `explicit-42` (unmirrored)");
  });

  it("records unknown sources as unknown when neither header nor argument is passed", async () => {
    await callRemember({ key: "fact/remote-unknown", type: "fact", content: "No source headers." });
    const content = await storedContent("fact/remote-unknown");
    expect(content).toContain("- Session: unknown");
    expect(content).toContain("- Issue/PR: unknown");
  });
});
