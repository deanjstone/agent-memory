-- argus#791: per-IP fixed-window counters for the OAuth routes an anonymous
-- caller can drive (POST /register, POST /authorize). See src/oauth/rateLimit.ts.
--
-- A D1 table rather than the Workers Rate Limiting binding: the binding counts
-- per Cloudflare location and is eventually consistent, so it cannot give an
-- exact Retry-After or a limit that holds across locations, and it would be the
-- first binding the scoped deploy token has to carry. This table needs nothing
-- the deploy workflow does not already do: it applies migrations before every
-- deploy.
--
-- `key` is `<route>:<caller>`, where caller is the client IP (an IPv6 address
-- reduced to its /64). `window_start` is epoch seconds, aligned to the route's
-- window. A row is reset in place when its window has passed, and every hit
-- deletes rows whose window ended, so the table holds at most one row per
-- caller per route that was active in the last window.
CREATE TABLE IF NOT EXISTS oauth_rate_limit (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_rate_limit_window_end ON oauth_rate_limit (window_end);
