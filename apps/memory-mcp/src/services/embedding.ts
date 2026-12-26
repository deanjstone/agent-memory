const OLLAMA_MODEL = "nomic-embed-text";

// nomic-embed-text uses task-type prefixes for asymmetric embedding.
// These are prepended to the text before sending to Ollama.
const PREFIX_DOCUMENT = "search_document: ";
const PREFIX_QUERY = "search_query: ";

function getOllamaHost(): string | null {
  return process.env.OLLAMA_HOST ?? null;
}

export function isEmbeddingEnabled(): boolean {
  return getOllamaHost() !== null;
}

async function embed(text: string): Promise<number[]> {
  const host = getOllamaHost();
  if (!host) throw new Error("OLLAMA_HOST is not configured");

  const response = await fetch(`${host}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, input: text }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama /api/embed ${response.status}: ${body}`);
  }

  const data = (await response.json()) as { embeddings: number[][] };
  return data.embeddings[0];
}

export async function embedDocument(text: string): Promise<number[]> {
  return embed(`${PREFIX_DOCUMENT}${text}`);
}

export async function embedQuery(text: string): Promise<number[]> {
  return embed(`${PREFIX_QUERY}${text}`);
}

// --- Worker-side (Workers AI) embeddings ---
// Unlike the stdio path above (local Ollama, only reachable from a machine
// running Ollama), this runs inside the Worker itself via the AI binding —
// every client that routes through memory.example.com gets real semantic
// search, not just stdio. bge-base-en-v1.5's model card doesn't document
// nomic's asymmetric query/passage prefix convention, so text is embedded
// as-is here rather than porting PREFIX_DOCUMENT/PREFIX_QUERY.
const WORKERS_AI_MODEL = "@cf/baai/bge-base-en-v1.5";

interface WorkersAiEmbedResponse {
  data: number[][];
}

// argus#1056: embeddings repeat (the same memory is re-embedded on every
// upsert, the same query text on every recall), so this is the one Workers AI
// call that opts into AI Gateway's response cache. 30 days: the model is
// pinned, so a hit is byte-identical to a fresh call.
const GATEWAY_CACHE_TTL_SECONDS = 2_592_000;
const GATEWAY_APP_METADATA = "memory-mcp";

export interface WorkersAiEmbedOptions {
  /** AI Gateway id (the AI_GATEWAY_ID var). Unset or blank calls Workers AI directly. */
  gatewayId?: string;
}

/** The one method of the Workers AI binding the client calls, so a test can stand in with just it. */
export interface WorkersAiRunner {
  run(model: typeof WORKERS_AI_MODEL, inputs: { text: string[] }, options?: AiOptions): Promise<unknown>;
}

export function createWorkersAiEmbedClient(
  ai: WorkersAiRunner,
  options: WorkersAiEmbedOptions = {}
): {
  document(text: string): Promise<number[]>;
  query(text: string): Promise<number[]>;
} {
  const gatewayId = options.gatewayId?.trim();
  const gateway = gatewayId
    ? { gateway: { id: gatewayId, cacheTtl: GATEWAY_CACHE_TTL_SECONDS, metadata: { app: GATEWAY_APP_METADATA } } }
    : undefined;
  async function run(text: string): Promise<number[]> {
    const result = (await ai.run(WORKERS_AI_MODEL, { text: [text] }, gateway)) as WorkersAiEmbedResponse;
    const vec = result.data[0];
    if (!vec) throw new Error(`Workers AI returned no embedding for model ${WORKERS_AI_MODEL}`);
    return vec;
  }
  return { document: run, query: run };
}
