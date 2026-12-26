// Abuse limits for the OAuth routes an anonymous caller can drive (argus#791).
//
//   POST /register    per-IP fixed window, counted before the body is parsed,
//                     so an invalid registration costs the caller the same as
//                     a valid one
//   POST /authorize   per-IP fixed window on the credential form, the one
//                     place the owner credential can be guessed at
//   pending clients   a dynamically registered client expires an hour after
//                     registering unless the owner signs in with it, and at
//                     most PENDING_CLIENT_CAP can be pending at once, so
//                     callers spread over many IPs still cannot fill oauth_kv
//
// Counters live in D1 (migrations/0006_oauth_rate_limit.sql, which says why
// not the Rate Limiting binding). The caller is CF-Connecting-IP, which
// Cloudflare sets at the edge and a client cannot override; an IPv6 address
// counts as its /64, the smallest block one subscriber is usually given.

export interface RateLimit {
  /** Prefix of the counter key, one per limited route. */
  name: string;
  limit: number;
  windowSeconds: number;
}

export const REGISTER_LIMIT: RateLimit = { name: "register", limit: 10, windowSeconds: 60 * 60 };
export const AUTHORIZE_LIMIT: RateLimit = { name: "authorize", limit: 10, windowSeconds: 10 * 60 };

export const PENDING_CLIENT_TTL_SECONDS = 60 * 60;
export const PENDING_CLIENT_CAP = 50;

const STALE_SWEEP_BATCH = 50;

/** Seconds until the caller may retry, or null when the request is within the limit. */
export type LimitResult = { retryAfter: number } | null;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function callerKey(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  // An IPv4-mapped IPv6 address (::ffff:192.0.2.1) is the IPv4 caller.
  if (ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1);
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const prefix = groups.slice(0, 4).map((group) => parseInt(group || "0", 16).toString(16));
  return `${prefix.join(":")}::/64`;
}

export async function hitRateLimit(db: D1Database, limit: RateLimit, caller: string): Promise<LimitResult> {
  const now = nowSeconds();
  const windowStart = now - (now % limit.windowSeconds);
  const windowEnd = windowStart + limit.windowSeconds;
  const [, upserted] = await db.batch<{ count: number; window_end: number }>([
    db
      .prepare(
        `DELETE FROM oauth_rate_limit WHERE key IN
           (SELECT key FROM oauth_rate_limit WHERE window_end <= ? LIMIT ?)`
      )
      .bind(now, STALE_SWEEP_BATCH),
    db
      .prepare(
        `INSERT INTO oauth_rate_limit (key, window_start, window_end, count) VALUES (?, ?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN oauth_rate_limit.window_start = excluded.window_start
                        THEN oauth_rate_limit.count + 1 ELSE 1 END,
           window_start = excluded.window_start,
           window_end = excluded.window_end
         RETURNING count, window_end`
      )
      .bind(`${limit.name}:${caller}`, windowStart, windowEnd),
  ]);
  const row = upserted.results[0];
  if (!row || row.count <= limit.limit) return null;
  return { retryAfter: Math.max(row.window_end - now, 1) };
}

// A pending client is one whose row still carries the short expiry set by
// markClientPending; signing in moves it back to the library's full
// registration lifetime, far beyond the pending window.
export async function checkPendingClientCap(db: D1Database): Promise<LimitResult> {
  const now = nowSeconds();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS pending, MIN(expires_at) AS oldest FROM oauth_kv
       WHERE key >= 'client:' AND key < 'client;' AND expires_at > ? AND expires_at <= ?`
    )
    .bind(now, now + PENDING_CLIENT_TTL_SECONDS)
    .first<{ pending: number; oldest: number | null }>();
  if (!row || row.pending < PENDING_CLIENT_CAP || row.oldest === null) return null;
  return { retryAfter: Math.max(row.oldest - now, 1) };
}

export async function markClientPending(db: D1Database, clientId: string): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(`UPDATE oauth_kv SET expires_at = MIN(COALESCE(expires_at, ?1), ?1) WHERE key = ?2`)
    .bind(now + PENDING_CLIENT_TTL_SECONDS, `client:${clientId}`)
    .run();
}

// Restores the expiry the library stamped on the record when it registered
// the client, so its own half-life renewal carries on from there. A record
// with no stamp was written to last, so it goes back to no expiry.
export async function markClientAuthorized(db: D1Database, clientId: string): Promise<void> {
  await db
    .prepare(`UPDATE oauth_kv SET expires_at = json_extract(value, '$.registrationExpiresAt') WHERE key = ?`)
    .bind(`client:${clientId}`)
    .run();
}

export function tooManyRequests(result: { retryAfter: number }): Response {
  return Response.json(
    { error: "too_many_requests", error_description: "Too many requests; retry later." },
    {
      status: 429,
      headers: { "Retry-After": String(result.retryAfter), "Cache-Control": "no-store" },
    }
  );
}
