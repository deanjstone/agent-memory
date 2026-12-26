import { localDateString, type CaptureInput, type MemoryType } from "./capture.js";
import { mcpUrl } from "./lib/links.js";
import type { LinkOptions } from "./lib/links-core.js";

// A `vault: context` capture is written through memory-mcp's remote endpoint, the
// sanctioned write path (context#427, quick-capture#17): the Worker's `memory_remember`
// stores the row, and the memory reconciler mirrors it into the CONTEXT vault as
// MEMORY/<type>_<slug>.md. quick-capture never touches the vault's files or git itself.

// An idea, task or bug has no memory type of its own; `question` (an open item awaiting an
// answer) is the closest of the eight, and the page stays visible in the vault for triage.
const NON_MEMORY_TYPE: MemoryType = "question";

// memory-mcp's limits (src/constants.ts there): key 200, tag 50, mirror description 150.
const MAX_KEY_LENGTH = 200;
const MAX_TAG_LENGTH = 50;
const MAX_DESCRIPTION_LENGTH = 150;
const MAX_KEY_SLUG_LENGTH = 60;
const REQUEST_TIMEOUT_MS = 15_000;

export interface MemoryWrite {
  key: string;
  content: string;
  tags: string[];
  type: MemoryType;
  description: string;
}

export type MemoryWriter = (write: MemoryWrite) => Promise<void>;

export class MemoryWriteError extends Error {}

function slugify(value: string, separator: string, maxLength: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`^${separator}+|${separator}+$`, "g"), "")
    .slice(0, maxLength)
    .replace(new RegExp(`${separator}+$`), "");
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

export function buildMemoryWrite(input: CaptureInput, now: Date, sequence: number): MemoryWrite {
  const type = input.candidate_type ?? NON_MEMORY_TYPE;
  const date = localDateString(now);
  const slug = slugify(input.title, "_", MAX_KEY_SLUG_LENGTH) || "capture";
  // The daily sequence makes the key unique, so a repeated title never lands on an
  // existing memory (memory_remember refuses an update that carries no reason).
  const key = `${type}_${slug}_${date.replaceAll("-", "")}_${String(sequence).padStart(3, "0")}`.slice(
    0,
    MAX_KEY_LENGTH,
  );

  const tags = ["quick-capture", `capture-${input.capture_type}`];
  if (input.repo) {
    const repoSlug = slugify(input.repo, "-", MAX_TAG_LENGTH - "repo-".length);
    if (repoSlug) tags.push(`repo-${repoSlug}`);
  }

  const footer = `Captured by quick-capture (${input.capture_type}) on ${date}${input.repo ? ` for ${input.repo}` : ""}.`;

  return {
    key,
    content: `${input.body}\n\n---\n${footer}`,
    tags,
    type,
    description: truncate(input.title, MAX_DESCRIPTION_LENGTH),
  };
}

/**
 * memory-mcp's endpoint, built from the links registry. `origin` (MEMORY_MCP_ORIGIN) replaces the
 * scheme, host and port only, for a local or preview run: the path stays the registry's, and an
 * origin that carries a path (a full endpoint URL) is refused. An empty origin means none.
 */
export function memoryMcpUrl(
  origin?: string,
  links: { readonly mcpUrl: (id: "memory", options?: LinkOptions) => string } = { mcpUrl },
): string {
  return origin ? links.mcpUrl("memory", { origin }) : links.mcpUrl("memory");
}

export interface MemoryWriterConfig {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
}

interface ToolCallReply {
  error?: { message?: string };
  result?: { isError?: boolean; content?: { type?: string; text?: string }[] };
}

export function createMemoryWriter({ url, token, fetchImpl = fetch }: MemoryWriterConfig): MemoryWriter {
  return async (write) => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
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
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MemoryWriteError(`memory-mcp request failed: ${(err as Error).message}`);
    }

    if (!res.ok) {
      throw new MemoryWriteError(`memory-mcp returned HTTP ${res.status}`);
    }

    let reply: ToolCallReply;
    try {
      reply = (await res.json()) as ToolCallReply;
    } catch {
      throw new MemoryWriteError("memory-mcp returned a body that is not JSON");
    }

    if (reply.error) {
      throw new MemoryWriteError(`memory-mcp rejected the call: ${reply.error.message ?? "unknown error"}`);
    }
    if (!reply.result) {
      throw new MemoryWriteError("memory-mcp returned no result for memory_remember");
    }
    if (reply.result.isError) {
      const text = reply.result.content?.map((part) => part.text ?? "").join(" ").trim();
      throw new MemoryWriteError(`memory_remember refused the write: ${text || "no reason given"}`);
    }
  };
}
