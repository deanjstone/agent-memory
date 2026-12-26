// Abstraction over Cloudflare Vectorize so services/d1.ts is testable without
// a real Vectorize index — @cloudflare/vitest-pool-workers simulates D1/KV/R2/
// Durable Objects locally but not Vectorize, so tests inject a fake
// implementation of this interface instead (see test/workers/d1.test.ts).
// worker.ts wires the real Vectorize binding through a thin adapter in
// production, and passes null when the binding is absent.

export type VectorMetadataValue = string | number | boolean;
export type VectorMetadata = Record<string, VectorMetadataValue>;

export interface VectorMatch {
  id: string;
  score: number;
}

export interface VectorSearchClient {
  upsert(id: string, values: number[], metadata: VectorMetadata): Promise<void>;
  query(vector: number[], opts: { topK: number; filter?: VectorMetadata }): Promise<VectorMatch[]>;
}

// Same reasoning applies to embedding generation: Workers AI has no local
// simulation either, so it's injected the same way as the vector store.
export interface EmbedClient {
  document(text: string): Promise<number[]>;
  query(text: string): Promise<number[]>;
}

// Thin adapter over the real Vectorize binding — wired in worker.ts only.
// Tests use the fake in test/workers/d1.test.ts instead.
export class CloudflareVectorizeClient implements VectorSearchClient {
  constructor(private readonly index: VectorizeIndex) {}

  async upsert(id: string, values: number[], metadata: VectorMetadata): Promise<void> {
    await this.index.upsert([{ id, values, metadata }]);
  }

  async query(vector: number[], opts: { topK: number; filter?: VectorMetadata }): Promise<VectorMatch[]> {
    const result = await this.index.query(vector, { topK: opts.topK, filter: opts.filter });
    return result.matches.map((m) => ({ id: m.id, score: m.score }));
  }
}
