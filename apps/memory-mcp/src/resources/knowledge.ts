import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getKnowledgeSummary, buildKnowledgeMarkdown } from "../services/knowledge.js";

const RESOURCE_URI = "knowledge://overview";

export function registerKnowledgeResources(server: McpServer): void {
  server.resource(
    "knowledge-overview",
    RESOURCE_URI,
    {
      title: "Knowledge Graph Overview",
      description: "Markdown summary of the personal knowledge graph — recent conversations, topic clusters, and counts. Sourced from knowledge.example.com.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      const summary = await getKnowledgeSummary();
      const text = buildKnowledgeMarkdown(summary);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text }],
      };
    }
  );
}
