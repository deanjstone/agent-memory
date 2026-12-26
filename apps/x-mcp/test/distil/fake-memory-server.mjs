// A stand-in for memory-mcp's stdio server: logs each memory_remember call to $FAKE_LOG.
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake-memory", version: "0.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "memory_remember", description: "fake", inputSchema: { type: "object" } }],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ name: request.params.name, arguments: request.params.arguments })}\n`);
  const mode = process.env.FAKE_MODE;
  if (mode === "slow") await new Promise((resolve) => setTimeout(resolve, 2000));
  if (mode === "error") {
    return { isError: true, content: [{ type: "text", text: '"x-hooks" already exists — pass `reason`.' }] };
  }
  const status = mode === "not-pushed" ? "written-not-pushed" : "written";
  return {
    content: [{ type: "text", text: `Stored: **x-hooks**` }],
    structuredContent: { key: "x-hooks", mirror_status: status },
  };
});

await server.connect(new StdioServerTransport());
