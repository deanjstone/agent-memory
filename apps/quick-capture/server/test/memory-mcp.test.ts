import { describe, it, expect } from "vitest";
import { buildMemoryWrite, createMemoryWriter, memoryMcpUrl, MemoryWriteError } from "../src/memory-mcp.js";
import { mcpUrl } from "../src/lib/links.js";
import type { CaptureInput } from "../src/capture.js";

const now = new Date("2026-11-17T09:30:00Z");

const memoryCapture: CaptureInput = {
  title: "Prefer pnpm",
  body: "Use pnpm for personal projects.",
  capture_type: "memory",
  candidate_type: "preference",
  vault: "context",
};

// The endpoint a context capture is written to comes from the links registry, never a literal.
// MEMORY_MCP_ORIGIN may replace the origin only; the registry keeps the path (quick-capture#5).
describe("memoryMcpUrl", () => {
  it("is the registry's memory MCP endpoint when no origin is given", () => {
    expect(memoryMcpUrl()).toBe(mcpUrl("memory"));
    expect(memoryMcpUrl("")).toBe(mcpUrl("memory"));
    expect(memoryMcpUrl()).toMatch(/^https:\/\/[^/]+\/mcp$/);
  });

  it("swaps the origin and keeps the registry's path", () => {
    expect(memoryMcpUrl("http://localhost:8787")).toBe("http://localhost:8787/mcp");
    expect(memoryMcpUrl("https://memory.test")).toBe("https://memory.test/mcp");
  });

  it("refuses an origin that carries a path, such as a full endpoint URL", () => {
    expect(() => memoryMcpUrl("https://memory.test/mcp")).toThrow(/no path/);
  });

  it("refuses a value that is not a URL", () => {
    expect(() => memoryMcpUrl("memory.test")).toThrow(/not a URL/);
  });
});

describe("buildMemoryWrite", () => {
  it("turns a memory capture into a memory of its candidate_type with a unique key", () => {
    const write = buildMemoryWrite(memoryCapture, now, 3);

    expect(write.type).toBe("preference");
    expect(write.key).toBe("preference_prefer_pnpm_20261117_003");
    expect(write.description).toBe("Prefer pnpm");
    expect(write.tags).toEqual(["quick-capture", "capture-memory"]);
    expect(write.content).toBe(
      "Use pnpm for personal projects.\n\n---\nCaptured by quick-capture (memory) on 2026-11-17.",
    );
  });

  it("files an idea, task or bug as a question memory so it still reaches the vault", () => {
    for (const captureType of ["idea", "task", "bug"] as const) {
      const write = buildMemoryWrite(
        { title: "Ship the widget", body: "Needs a blue button.", capture_type: captureType, vault: "context" },
        now,
        1,
      );
      expect(write.type).toBe("question");
      expect(write.key).toBe("question_ship_the_widget_20261117_001");
      expect(write.tags).toEqual(["quick-capture", `capture-${captureType}`]);
    }
  });

  it("carries the repo into a tag and the footer", () => {
    const write = buildMemoryWrite({ ...memoryCapture, repo: "Quick.Capture" }, now, 1);

    expect(write.tags).toContain("repo-quick-capture");
    expect(write.content).toMatch(/for Quick\.Capture\.$/);
  });

  it("keeps the key unique per sequence even for the same title", () => {
    expect(buildMemoryWrite(memoryCapture, now, 1).key).not.toBe(buildMemoryWrite(memoryCapture, now, 2).key);
  });

  it("falls back to a fixed slug when the title has no letters or digits", () => {
    expect(buildMemoryWrite({ ...memoryCapture, title: "???" }, now, 1).key).toBe("preference_capture_20261117_001");
  });

  it("bounds the key, the tags and the description", () => {
    const write = buildMemoryWrite(
      { ...memoryCapture, title: "x".repeat(200), repo: "r".repeat(100) },
      now,
      1,
    );

    expect(write.key.length).toBeLessThanOrEqual(200);
    expect(write.description.length).toBeLessThanOrEqual(150);
    for (const tag of write.tags) expect(tag.length).toBeLessThanOrEqual(50);
  });

  it("never sends a source: tag, which memory-mcp stamps itself", () => {
    expect(buildMemoryWrite(memoryCapture, now, 1).tags.some((tag) => tag.startsWith("source:"))).toBe(false);
  });
});

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const stored = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Stored: **k**" }] } };

describe("createMemoryWriter", () => {
  const write = buildMemoryWrite(memoryCapture, now, 1);

  it("calls memory_remember on the remote endpoint with the bearer token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init: init ?? {} });
      return reply(stored);
    };
    const writer = createMemoryWriter({ url: "https://memory.test/mcp", token: "tkn", fetchImpl });

    await writer(write);

    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls;
    expect(url).toBe("https://memory.test/mcp");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      authorization: "Bearer tkn",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_remember",
        arguments: {
          key: write.key,
          content: write.content,
          tags: write.tags,
          type: write.type,
          description: write.description,
        },
      },
    });
  });

  it("throws when the endpoint answers with an HTTP error", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "tkn",
      fetchImpl: async () => reply({ error: "Unauthorized" }, 401),
    });

    await expect(writer(write)).rejects.toThrow(MemoryWriteError);
    await expect(writer(write)).rejects.toThrow(/HTTP 401/);
  });

  it("throws the tool's message when memory_remember reports isError", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "tkn",
      fetchImpl: async () =>
        reply({
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "key already exists" }] },
        }),
    });

    await expect(writer(write)).rejects.toThrow(/key already exists/);
  });

  it("throws on a JSON-RPC error", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "tkn",
      fetchImpl: async () => reply({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad params" } }),
    });

    await expect(writer(write)).rejects.toThrow(/bad params/);
  });

  it("wraps a network failure and never puts the token in the message", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "super-secret-token",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });

    const failure = await writer(write).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(MemoryWriteError);
    expect(String((failure as Error).message)).toMatch(/fetch failed/);
    expect(String((failure as Error).message)).not.toContain("super-secret-token");
  });

  it("throws when the reply carries neither a result nor an error", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "tkn",
      fetchImpl: async () => reply({ jsonrpc: "2.0", id: 1 }),
    });

    await expect(writer(write)).rejects.toThrow(/no result/);
  });

  it("throws on a body that is not JSON", async () => {
    const writer = createMemoryWriter({
      url: "https://memory.test/mcp",
      token: "tkn",
      fetchImpl: async () => new Response("<html>", { status: 200 }),
    });

    await expect(writer(write)).rejects.toThrow(MemoryWriteError);
  });
});
