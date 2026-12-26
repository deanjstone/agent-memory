# Architecture — argus-memory-mcp

## System Overview

```
Claude Code (WSL2)  ─┐
Claude Code (VM)    ─┤── MCP tools ──► Vercel (HTTP) ──► Supabase (postgres)
Claude.ai chat      ─┘                      │
                                     memory_snapshot
                                            │
                              ~/.claude/memory-snapshot.md  (local replica)
```

Three layers:
1. **Cloud source of truth** — Supabase `memories` table with full-text search and pgvector column
2. **MCP server** — TypeScript, stateless HTTP transport on Vercel; also runnable as stdio locally
3. **Local replica** — `scripts/sync-snapshot.mjs` cron pulls Supabase and writes `~/.claude/memory-snapshot.md`

## Source Layout

```
src/
├── app.ts              Express app (no listen — Vercel-compatible)
├── index.ts            Local entry (stdio or HTTP with listen)
├── server.ts           McpServer factory — creates a new instance per request
├── types.ts
├── constants.ts
├── services/
│   └── supabase.ts     All DB operations (CRUD, FTS, snapshot)
└── tools/
    └── memory.ts       6 MCP tool definitions
```

## Database Schema

```sql
memories (
  key        text  UNIQUE NOT NULL,        -- namespaced slug, e.g. project/foo/bar
  content    text  NOT NULL,
  tags       text[] NOT NULL DEFAULT '{}', -- GIN index; first tag = snapshot section
  fts        tsvector GENERATED ALWAYS,    -- full-text search (tsvector from content)
  embedding  vector(1536)                  -- pgvector; currently NULL, reserved for semantic search
)
```

- RLS enabled with `USING(false)` — all access via `service_role` key, which bypasses RLS
- GIN index on `tags` for tag-filter queries
- `tsvector` auto-generated for FTS queries

## MCP Tools

| Tool | Operation |
|---|---|
| `memory_remember` | Upsert a memory by key |
| `memory_recall` | Get a memory by exact key |
| `memory_list` | List memories, optionally filtered by tag |
| `memory_search` | Full-text search across content |
| `memory_forget` | Delete a memory by key |
| `memory_snapshot` | Group all memories by first tag → markdown snapshot |

## Stateless Design

Each Vercel request creates a new `McpServer` instance in `server.ts`. There is no in-memory session state. All persistence is in Supabase. This allows horizontal scaling and zero cold-start state corruption.

## Key Naming Convention

```
project/<name>/<aspect>    e.g. project/example-app/deployment
conventions/<topic>        e.g. conventions/secrets-in-config
context/<aspect>           e.g. context/environments
personal/<topic>           e.g. personal/identity
```

First tag = snapshot section header (used by `memory_snapshot`).

## Deployment

- **MCP endpoint:** Vercel serverless (`vercel.json` routes all traffic to `app.ts`)
- **URL:** `https://memory.example.com/mcp`
- **Local sync:** `scripts/sync-snapshot.mjs` — called by cron or `PreCompact` hook
