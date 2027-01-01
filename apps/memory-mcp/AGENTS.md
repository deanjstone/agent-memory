# AGENTS.md

`memory-mcp` is the Argus memory MCP server: a Cloudflare Worker (`memory.example.com`, Worker
`argus-memory-mcp`) and a stdio runtime for Claude Code on WSL2, the laptop and the homelab. This file has the
working rules, commands and architecture; `README.md` has setup, wiring and deploy.

## Working rules

- **Branch + PR.** Work on a branch off `origin/main` in your own worktree; push small `type: subject`
  commits regularly and open a draft PR on the first push. Run `pnpm check` once before marking it ready and
  keep its `check: pass <sha>` line. Rebase onto `origin/main` when it moves and push with
  `--force-with-lease` (own PR branch only). Merge with `gh pr merge --rebase --delete-branch` once every
  check on the head SHA is green; no direct pushes to `main`. Run the tests single-worker on a small
  machine: `CHECK_VITEST_ARGS=--maxWorkers=1 pnpm check`.
- **A push to `main` deploys nothing.** Production changes when the owner promotes a `main` commit
  to `deploy` on the ops-hub card. That push deploys the Worker, publishes the stdio release, and
  installs the host units and runs `fetch-install` on both hosts (`deploy.yml`), and cuts no version:
  `release.yml` was removed
  (config/1979). An agent never pushes
  `deploy`, dispatches a deploy or runs `deploy.sh fetch-install` or `install-units`.
- **The memory system is live.** Sessions write memories through this server. A change to a tool's
  name, schema or result, the stdio `.env` the installer writes, the D1 schema or the mirror write
  path is a change to what the owner can do: ship it additively, with a migration that is safe to
  run against the live database first.
- **`bearer-auth` is vendored** in `src/utils/bearerAuth.ts`, pinned by `test/node/bearerAuth.test.ts`.
  It was `@argus/bearer-auth` in argus; keep the copy and its test in step if the original changes.
- **Commit types.** Versions and tags are retired, so the type now only says what the commit does:
  use `feat`, `fix`, `perf`, `revert`, `chore`, `docs`, `ci`, `test` or `refactor` as before.
- **Secrets** come from Bitwarden. Never commit `.env`; `.dev.vars*` is gitignored.

## What this is

Persistent memory MCP server for Claude Code. Stores key-value memories in Supabase, exposed via MCP stdio (used by Claude locally) and a Cloudflare Workers HTTP endpoint. Provides tools: memory_remember, memory_recall, memory_search, memory_list, memory_forget, memory_snapshot, memory_index_sessions.

## Commands

```bash
pnpm run build       # tsc → dist/
pnpm run typecheck   # type-check without emitting
pnpm start           # run compiled stdio server (used by Claude Code)
pnpm run dev         # wrangler dev — local CF Workers HTTP server
pnpm run check       # the local check CI runs: typecheck, lint, build, smoke test, unit tests (run once before marking a PR ready)
pnpm run deploy      # break-glass `wrangler deploy`, refused unless this checkout is origin/deploy; production deploys by promotion (README, Deploy and release)
pnpm run sync        # bidirectional local↔remote Supabase sync
pnpm run sync-snapshot  # write memory-snapshot.md from Supabase
```

`pnpm run test` runs both vitest projects — `test/node/` under Node and `test/workers/`
under @cloudflare/vitest-pool-workers against simulated D1. Type-checking
(`pnpm run typecheck`) is a second gate, not the only one.

**Package manager:** pnpm. Never use npm or yarn. Read `.claude/SYSTEM.md` before making structural changes.

Local manual testing with MCP Inspector:
```bash
# stdio
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  npx @modelcontextprotocol/inspector node dist/index.js

# CF Workers HTTP (after wrangler dev, with MCP_DEV_ALLOW_UNAUTHENTICATED=1
# or MCP_AUTH_TOKEN in .dev.vars; /mcp returns 503 with neither)
npx @modelcontextprotocol/inspector http://localhost:8787/mcp
```

## Architecture

Two-layer design:

```
Claude Code (local)
        │ stdio (JSON-RPC over stdin/stdout)
        ▼
src/index.ts  ──►  Supabase postgres
                      memories table
                         tsvector FTS
                         pgvector (nullable)

Claude.ai / remote clients
        │ HTTP (JSON-RPC over HTTPS)
        ▼
src/worker.ts (CF Workers)  ──►  Supabase postgres
        │ (also: cron)
        ▼
scripts/sync-snapshot.mjs
        │ direct SQL (no MCP)
        ▼
~/.claude/memory-snapshot.md
```

### Transport modes

`src/index.ts` is the stdio entry point. It spawns an `McpServer` over stdin/stdout and is used when Claude Code runs the server as a subprocess.

`src/worker.ts` is the Cloudflare Workers entry point. It uses Hono for routing and `WebStandardStreamableHTTPServerTransport` (Web Standard `Request/Response` API) for stateless HTTP MCP. Each request creates a new server + transport instance.

The `setRemoteClient()` export in `src/services/supabase.ts` injects CF Worker bindings into the Supabase singleton on first request. Subsequent requests on the same warm isolate reuse the cached client.

### Data layer

All Supabase operations are in `src/services/supabase.ts`. The client is a module-level singleton, lazily initialized.

The `memories` table has:
- `key` — unique text, primary identifier
- `tags` — `text[]` with a GIN index; filtered with `.contains()`
- `fts` — generated `tsvector` over `key || ' ' || content`; queried with `websearch_to_tsquery`
- `embedding` — nullable `vector(1536)`; column and `ivfflat` index exist but are unpopulated until an embedding step is added

RLS is enabled with a restrictive `USING (false)` policy. The `service_role` key bypasses RLS entirely — it is the only credential this server uses.

### MCP tools

The six core tools are registered in `src/tools/memory.ts` via `registerMemoryTools(server)`. Tool input validation uses Zod schemas passed directly to `server.registerTool()`. Constants for limits (key length, content length, search limits) live in `src/constants.ts`.

`memory_recall` and `memory_search` fence each memory body in the text result between `<<<MEMORY_DATA …>>>` and `<<<END_MEMORY_DATA>>>` lines, labelled untrusted data (argus#814); `structuredContent` keeps the raw rows.

`memory_snapshot` groups all memories by their first tag into `## section` headers and is the source format for `~/.claude/memory-snapshot.md`.

`memory_index_sessions` (`src/tools/sessionIndex.ts`) is **stdio-only** — it scans local Claude Code session transcripts (`~/.claude/projects/*/*.jsonl`) and upserts condensed per-session excerpts as memories tagged `session`, so they become searchable via the existing `memory_search`/`memory_list` tools. It tracks per-file mtime/size in `~/.claude/mcp-memory/session-index-state.json` for incremental reindexing. A user turn that matches a secret shape (`src/utils/secretShape.ts`, mirroring argus-config's `hooks/secret-patterns.sh`) is dropped whole, never redacted (argus#813). It is registered only in `src/index.ts`, never in `src/worker.ts` — CF Workers has no filesystem access to read local transcripts.

`scripts/sync-snapshot.ts` renders through the same function (`src/utils/snapshot.ts`, compiled beside it by `tsconfig.shared.json`) but reads the store directly — it does **not** use the MCP protocol (no `initialize` handshake needed for a read-only cron script). Only the header differs.

### Memory graph (`GET /api/graph`, argus#1048)

Read-only, for the ops hub's Memory map. Same auth as the rest of `/api`: `MCP_AUTH_TOKEN` or the read-only `MCP_READ_TOKEN`, never public. Response: `nodes` (`id` = key, `title`, `type`, `topics`, `updated`; never the body), `links` (`kind: "link"` for markdown `[text](name.md)` references that resolve by key, mirror file stem or bare slug; `kind: "topic"` with a `topic` field for shared topics), `stats` (reference, resolved and unresolved counts; unresolved links are counted, never edges) and `truncated`. A pair with a link edge gets no topic edge, and a pair gets at most one topic edge.

Topic edges are capped per topic at `TOPIC_EDGE_CAP` (120, `src/utils/memoryGraph.ts`): a topic whose full clique fits is a clique, a bigger one is a chain through its most recently updated members, and it is named in `stats.topics.capped`. Topics come from the row's `topics` column (migration `0007_topics.sql`; null until the row is written with topics or back-filled). `memory_remember` and the files-to-store reindex write it; `scripts/backfill-topics.ts` fills it from the vault's `topics:` frontmatter through `POST /api/setMemoryTopics` (full token only; sets topics and nothing else). The graph never reads `tags` as topics.

Cached per isolate for 60 s (`src/services/graphCache.ts`) with an `ETag` (`If-None-Match` gets 304). The route only calls `getAllMemories`; it writes nothing.

## Module map

Vault-facing code is stdio-only and lives in `src/services/`:

| Path | Owns |
|---|---|
| `src/services/contextMirror.ts` | Mirror write: the page, commit and push to `~/cairn`, and the guards around them |
| `src/services/topicHubs.ts` | Runs the vault's `scripts/generate_topic_hubs.py` in the write's scratch worktree so the touched topic hubs land in the memory's own commit (argus#1053); never splits hubs |
| `src/services/contextReconciler.ts` | Store→files reconciler (ADR-005); its state file defaults to `<vault>/.claude/mcp-memory/context-reconcile-state.json` |
| `src/services/vaultLock.ts` | The flock(1) kb git lock every mirror write and reconcile holds |
| `src/services/contextReindex.ts` | Files→store reindex |
| `test/node/` | Real-git harness: suites build a throwaway vault and bare remote with `mkdtemp`; `setup.ts` points `KB_GIT_LOCK` at a temp lock |

## Runtime

The live stdio server is the installed release, never this checkout:

- Install dir: `~/.argus/argus-context-mcp-server/`, with `.env` (secrets from BWS) and `.deployed-version` (the installed `memory-mcp-<sha>` release tag). `cat` that file to answer "what version is deployed".
- Installed by `deploy.sh fetch-install` on every `deploy` push (the host install job in
  `deploy.yml`) and by the `memory-mcp-fetch-install` unit in `systemd/<env>/`.
- Flow and manual update: README.md [Local stdio — WSL2](README.md#local-stdio--wsl2); units: [systemd units](README.md#systemd-units).

## Agent skills

### Issue tracker

GitHub Issues in this repository are the authoritative record for all non-trivial work. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context — `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Key conventions

**Memory key naming** — use path-like segments:
```
project/<name>/<aspect>     # e.g. project/example-app/status
conventions/<topic>         # e.g. conventions/git-branches
context/<aspect>            # e.g. context/stack, context/active-work
personal/<topic>
```

**Tag conventions** — the first tag controls snapshot section grouping (maps to `## <tag>`). Common first tags: `project`, `convention`, `context`, `personal`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL` | Yes | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Service role key — bypasses RLS |
| `MCP_AUTH_TOKEN` | CF Workers only | Bearer token for HTTP auth; if unset, `/mcp`, `/authorize` and `/api` return 503 |
| `MCP_READ_TOKEN` | CF Workers only, optional | Read-only bearer for browser clients: `/api/listMemories`, `/api/searchMemories`, `/api/getMemoryByKey` (argus#1049) and `GET /api/graph` only (403 elsewhere, 401 on `/mcp`). Unset or empty disables it (argus#877) |
| `MCP_WRITE_TOKEN` | CF Workers only, optional | Write-only bearer for capture hosts (memory-mcp#9; BWS key `memory-mcp-write-token`): `/mcp` only, and only `initialize`/`ping`/`notifications/*`, `tools/list` and `tools/call` of `memory_remember` (anything else 403, `src/utils/writeScope.ts`); 401 on `/api`. Unset or empty disables it |
| `MCP_DEV_ALLOW_UNAUTHENTICATED` | No | `wrangler dev` only, in `.dev.vars`: `1` serves `/mcp` with no auth on a loopback host while `MCP_AUTH_TOKEN` is unset. Never in `wrangler.jsonc` |
| `LOCAL_SUPABASE_URL` | No | Local Supabase URL (stdio only — prefers this over `SUPABASE_URL`) |
| `LOCAL_SUPABASE_SERVICE_ROLE_KEY` | No | Local Supabase service role key |
| `SNAPSHOT_DEST` | No | Override destination for sync-snapshot.mjs |
| `AI_GATEWAY_ID` | No | CF Workers only, a `vars` entry: AI Gateway id for the Workers AI embedding calls (argus#1056). Unset or blank calls Workers AI directly |

`SUPABASE_SERVICE_ROLE_KEY` must never be committed. It is equivalent to database root access.

## Future work (per ADR-001)

- Semantic search: populate `embedding` via an embedding API (Voyage AI / OpenAI), then switch `searchMemories()` to cosine similarity via pgvector
- GitHub sync: have `sync-snapshot.mjs` commit the snapshot to a private repo
- Proactive injection: hook Claude Code session start to auto-call `memory_list` for the `context` tag
