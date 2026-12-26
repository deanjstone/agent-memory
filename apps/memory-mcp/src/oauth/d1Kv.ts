// A KV namespace backed by one D1 table (migrations/0005_oauth_kv.sql), so
// @cloudflare/workers-oauth-provider can run on the D1 database a Worker
// already has. The migration's header says why this is D1 and not KV.
//
// Only the surface the library calls is implemented: get (text or json), put
// with expirationTtl/expiration/metadata, delete, and prefix list with a
// cursor. Anything else throws, so a library upgrade that starts using more of
// KVNamespace fails loudly in tests instead of misbehaving in production.

const MAX_LIST_LIMIT = 1000;
const EXPIRED_SWEEP_BATCH = 50;

type Row = { key: string; value: string; metadata: string | null; expires_at: number | null };

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function expiresAt(options: { expirationTtl?: number; expiration?: number } | undefined): number | null {
  if (options?.expiration !== undefined) return options.expiration;
  if (options?.expirationTtl !== undefined) return nowSeconds() + options.expirationTtl;
  return null;
}

// LIKE treats % and _ as wildcards; library keys contain `_` (base64url ids),
// so the prefix match uses a range comparison instead of LIKE.
function prefixUpperBound(prefix: string): string {
  return prefix + "\u{10FFFF}";
}

function unsupported(name: string): never {
  throw new Error(`d1Kv: ${name} is not implemented`);
}

export function createD1KvNamespace(db: D1Database, table = "oauth_kv"): KVNamespace {
  async function get(key: string, options?: unknown): Promise<unknown> {
    const type = typeof options === "string" ? options : (options as { type?: string } | undefined)?.type ?? "text";
    if (type !== "text" && type !== "json") unsupported(`get type "${type}"`);
    const row = await db
      .prepare(`SELECT value FROM ${table} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .bind(key, nowSeconds())
      .first<{ value: string }>();
    if (!row) return null;
    return type === "json" ? JSON.parse(row.value) : row.value;
  }

  async function put(
    key: string,
    value: unknown,
    options?: { expirationTtl?: number; expiration?: number; metadata?: unknown }
  ): Promise<void> {
    if (typeof value !== "string") unsupported("put with a non-string value");
    const metadata = options?.metadata === undefined || options.metadata === null ? null : JSON.stringify(options.metadata);
    await db.batch([
      db
        .prepare(
          `INSERT INTO ${table} (key, value, metadata, expires_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, expires_at = excluded.expires_at`
        )
        .bind(key, value, metadata, expiresAt(options)),
      db
        .prepare(
          `DELETE FROM ${table} WHERE key IN (SELECT key FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?)`
        )
        .bind(nowSeconds(), EXPIRED_SWEEP_BATCH),
    ]);
  }

  async function del(key: string): Promise<void> {
    await db.prepare(`DELETE FROM ${table} WHERE key = ?`).bind(key).run();
  }

  async function list(options?: { prefix?: string | null; limit?: number; cursor?: string | null }) {
    const prefix = options?.prefix ?? "";
    const limit = Math.min(Math.max(options?.limit ?? MAX_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    // The cursor is the last key returned; keys sort as text, so paging resumes
    // strictly after it.
    const after = options?.cursor ?? "";
    const { results } = await db
      .prepare(
        `SELECT key, metadata, expires_at FROM ${table}
         WHERE key >= ? AND key < ? AND key > ? AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY key LIMIT ?`
      )
      .bind(prefix, prefixUpperBound(prefix), after, nowSeconds(), limit + 1)
      .all<Omit<Row, "value">>();
    const page = results.slice(0, limit);
    const complete = results.length <= limit;
    const keys = page.map((row) => {
      const listed: { name: string; expiration?: number; metadata?: unknown } = { name: row.key };
      if (row.expires_at !== null) listed.expiration = row.expires_at;
      if (row.metadata !== null) listed.metadata = JSON.parse(row.metadata);
      return listed;
    });
    const result: { keys: typeof keys; list_complete: boolean; cursor?: string; cacheStatus: null } = {
      keys,
      list_complete: complete,
      cacheStatus: null,
    };
    if (!complete) result.cursor = page[page.length - 1].key;
    return result;
  }

  // Only the methods the library calls exist, so the object is a partial KVNamespace; the
  // single cast below is the one place that says so.
  const namespace: Partial<Record<keyof KVNamespace, unknown>> = {
    get,
    put,
    delete: del,
    list,
    getWithMetadata: () => unsupported("getWithMetadata"),
  };
  return namespace as KVNamespace;
}
