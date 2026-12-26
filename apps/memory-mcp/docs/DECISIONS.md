# Architecture Decision Records

| ADR | Title | Status |
|-----|-------|--------|
| [ADR-001](decisions/adr-001-pnpm-global-cli-tools.md) | pnpm Standard with Global CLI Tool Installs | superseded by argus ADR-008 |
| [ADR-002](decisions/adr-002-mcp-dual-write-path.md) | MCP write path dual-writes to Supabase and cairn mirror | accepted (decision 5 superseded by ADR-003; carve-out extended by ADR-004; decision 1 narrowed by ADR-005; branch guard narrowed by ADR-007) |
| [ADR-003](decisions/adr-003-mirror-theme-index-write-target.md) | cairn mirror writes to theme index files, not root MEMORY.md | superseded by ADR-009 (was: decisions 2 and 3 amended by ADR-008) |
| [ADR-004](decisions/adr-004-session-log-carve-out.md) | Session logs commit straight to main, like the MCP write path | accepted |
| [ADR-005](decisions/adr-005-reconciler-mirrors-non-stdio-writes.md) | A reconciler mirrors non-stdio writes to cairn | accepted (decisions 2 and 5 amended by ADR-006) |
| [ADR-006](decisions/adr-006-tombstone-gated-reconciler-deletion.md) | Reconciler deletion is gated on a tombstone, never on absence | accepted (liveness signal amended 2026-09-30: `lastRunAt` moved to a per-machine heartbeat; untyped tombstones amended 2026-10-19, argus#762) |
| [ADR-007](decisions/adr-007-publish-then-reveal-mirror-writes.md) | Mirror writes are published to origin before the live vault changes | accepted |
| [ADR-008](decisions/adr-008-mirror-keeps-index-placement-reachable.md) | The mirror keeps a memory's index placement, and every index it writes reachable | superseded by ADR-009 |
| [ADR-009](decisions/adr-009-flat-memory-topics-frontmatter.md) | Memory membership is `topics:` frontmatter in a flat MEMORY/, with no theme indexes or inbox staging | accepted |

## Pre-ADR decision log (legacy, no individual ADR file)

Decisions made before this repo adopted the `docs/decisions/adr-NNN-*.md` format. Kept
here for history rather than backfilled into individual files.

### CF Workers — not Vercel (2026-06-11)

Migrated from Express + Vercel to Hono + Cloudflare Workers.

**Why:** Vercel deployed fine but was unused in practice (Claude Code uses stdio). CF Workers is the planned hosting platform for all example.com services; consolidating here reduces the number of platforms. Hono is purpose-built for edge runtimes and the MCP SDK now ships `WebStandardStreamableHTTPServerTransport` with native `Request/Response` support, so the Express adapter is no longer needed.

**Key changes:** `src/worker.ts` replaces `src/app.ts` + `api/mcp.ts`. `wrangler.toml` replaces `vercel.json`. The stdio transport for Claude Code is unchanged.

**Trade-off:** Cold starts are faster on CF Workers than Vercel Node functions. Logs go to CF logpush instead of Vercel runtime logs. Wrangler login required before first deploy.

### Vercel serverless — original serverless choice (superseded 2026-06-11)

A long-running server (Railway, Fly.io, a VPS) requires uptime management, restart policies, and costs money when idle. Vercel's serverless model scales to zero, has no idle cost, and deploys on git push. The MCP protocol is stateless HTTP — each request is independent, so serverless is a natural fit.

**Trade-off:** Cold starts add latency on the first request after a period of inactivity. Acceptable for a personal memory tool.

### Supabase — not PlanetScale, Neon, or raw SQLite

Supabase provides postgres + pgvector in a single hosted service with a generous free tier. pgvector is reserved for future semantic search. The Supabase JS client is well-maintained and works from both Vercel and local Node. PlanetScale (MySQL) lacks pgvector. Neon is similar but less established at time of decision. Raw SQLite doesn't work well in a stateless serverless environment.

### Full-text search via `tsvector` — not Typesense or Algolia

`tsvector` is built into postgres — no additional service, no API key, no quota. For a personal memory store with hundreds to low thousands of entries, postgres FTS is fast enough and requires zero operational overhead.

### pgvector column reserved but unpopulated

Adding the `embedding vector(1536)` column now avoids a schema migration later. The column is nullable so unpopulated rows are valid. This is a forward-looking decision — semantic search via embeddings (Voyage AI or OpenAI) is planned but not yet implemented.

**Update:** semantic search has since shipped (`005_semantic_search_rpc.sql`, `src/services/embedding.ts`, Ollama-backed, local-only). This entry is kept as-is for history; see the migration file for current behavior.

### Stateless McpServer per request — not shared singleton

A shared singleton McpServer would accumulate state across requests in a serverless environment where the same instance may handle requests from different users or sessions. Creating a new instance per request guarantees isolation and avoids subtle bugs from shared state.

### RLS with `USING(false)` + service_role bypass

RLS is enabled to prevent accidental public access via the Supabase anon key. The `service_role` key (used by the MCP server) bypasses RLS entirely. This is simpler than writing RLS policies for a single-user system where the server always has full access.

### Key naming convention: `section/name/aspect`

A flat keyspace would make `memory_list` and `memory_snapshot` grouping impossible. The namespaced convention (`project/foo/bar`, `context/environments`) allows filtering by prefix and groups the snapshot by the first path component.

### PreCompact hook for snapshot — not a scheduled cron

The PreCompact hook fires just before context compaction, which is the moment memory is most at risk of being lost. Snapshotting at this moment is more reliable than a time-based cron (which might not run between a session and its compaction). A cron is used for the local `memory-snapshot.md` file separately.
