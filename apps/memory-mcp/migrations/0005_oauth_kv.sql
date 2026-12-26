-- argus#701: storage for the OAuth 2.1 authorization server
-- (@cloudflare/workers-oauth-provider). The library is written against a KV
-- namespace (`env.OAUTH_KV`); src/oauth/d1Kv.ts adapts this table to that
-- interface instead, for two reasons:
--
--   1. No new Cloudflare resource. The deploy workflow already applies D1
--      migrations before every deploy, so this table exists the moment the code
--      that needs it does. A KV namespace would need provisioning by hand first.
--   2. Single-use authorization codes. The library spends a code by reading
--      the grant and writing it back without the code hash. Under KV that
--      write can take up to a minute to reach other locations, so a replay
--      served elsewhere still finds the code. D1 has one primary, so a spent
--      code is gone for every later read; only two exchanges racing inside the
--      same few milliseconds could both succeed.
--
-- What lands here is what the library writes: client registrations, grants
-- (props encrypted) and token records keyed by a SHA-256 of the token. No raw
-- access token, refresh token or authorization code is ever stored.
--
-- `metadata` is KV's per-key list metadata (JSON); the library uses it to
-- match grants during a list without reading each one. `expires_at` is epoch
-- seconds, NULL for no expiry. Reads treat an expired row as absent, so expiry
-- holds without any sweep; every write also deletes a batch of expired rows.
CREATE TABLE IF NOT EXISTS oauth_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  metadata TEXT,
  expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_oauth_kv_expires_at ON oauth_kv (expires_at);
