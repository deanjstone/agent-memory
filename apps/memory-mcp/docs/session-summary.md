# Session Summary — Claude Memory MCP

**Date:** 2026-05-09  
**Scope:** Design, scaffold, and security-review a cloud-backed MCP memory server for Claude Code and Claude.ai.

---

## Problem Statement

Claude has no persistent memory across sessions by default. The goal was a cloud-authoritative context store that:
- Is accessible from Claude Code running in WSL2, Windows native, and Claude.ai chat
- Replicates locally to both environments automatically
- Requires no manual copy-paste to resume context

---

## What Was Evaluated and Rejected

| Option | Reason rejected |
|---|---|
| `alexzhang13/rlm` | Recursive inference library for large-context LLM calls — unrelated to persistent memory |
| `mem0` | Python-first, adds external dependency; the owner already has Supabase + Vercel |
| Raw GitHub `CLAUDE.md` only | No structured query; read-only from Claude's perspective |
| Obsidian + iCloud sync | iCloud on WSL2 is unreliable; no API surface |

---

## Architecture Chosen

```
Claude Code (WSL2)  ─┐
Claude Code (Win)   ─┤─── MCP tools ───► Vercel (HTTP) ──► Supabase (postgres + pgvector)
Claude.ai chat      ─┘                        │
                                              ▼
                               cron sync-snapshot.mjs
                                              │
                              ~/.claude/memory-snapshot.md  (local replica)
```

**Three-layer design:**
1. **Cloud source of truth** — Supabase `memories` table; full-text search via `tsvector`; pgvector column ready for future semantic search
2. **MCP server** — TypeScript, stateless HTTP transport, deployed to Vercel; also runnable as stdio for local-only use
3. **Local replica** — `scripts/sync-snapshot.mjs` pulls Supabase directly (no MCP protocol) on a cron; writes `~/.claude/memory-snapshot.md`

---

## Files Produced

```
claude-memory-mcp/
├── src/
│   ├── app.ts              Express app (no listen — Vercel-compatible)
│   ├── index.ts            Local entry (stdio or HTTP with listen)
│   ├── server.ts           McpServer factory
│   ├── types.ts
│   ├── constants.ts
│   ├── services/
│   │   └── supabase.ts     All DB operations
│   └── tools/
│       └── memory.ts       6 MCP tools
├── api/
│   └── mcp.ts              Vercel serverless entry (exports app as default)
├── scripts/
│   └── sync-snapshot.mjs   Cron sync; calls Supabase directly
├── supabase/migrations/
│   └── 001_memories.sql    Table, indexes, RLS
└── docs/
    ├── session-summary.md  (this file)
    └── adr/
        └── 001-claude-memory-architecture.md
```

---

## Security Review — Issues Found and Fixed (18 total)

### Critical
| # | Issue | Fix |
|---|---|---|
| 1 | Vercel deployment broken — `app.listen()` incompatible with `@vercel/node` serverless | Split into `src/app.ts` + `api/mcp.ts`; `vercel.json` now points at `api/mcp.ts` |
| 2 | `supabase db push --db-url` is invalid CLI flag | Replaced with three valid options in README |
| 3 | `sync-snapshot.mjs` called MCP `tools/call` without `initialize` handshake | Rewrote script to call Supabase directly — no MCP protocol needed |

### High (security/correctness)
| # | Issue | Fix |
|---|---|---|
| 4 | No `.gitignore` — `SUPABASE_SERVICE_ROLE_KEY` in `.env` could be committed | Added `.gitignore` |
| 5 | No `try/catch` on `/mcp` handler — unhandled async rejection crashes Express 4 | Wrapped in `try/catch`; returns 500 on error |
| 6 | Auth middleware gated `/health` — uptime monitors blocked | Exempted `/health` from auth check |
| 7 | `@types/express@^5.0.0` with `express@^4.21.2` — major version mismatch | Corrected to `^4.17.25` |
| 8 | No body size limit on `express.json()` | Added explicit `{ limit: "50kb" }` |

### Medium (functional)
| # | Issue | Fix |
|---|---|---|
| 9 | Tags allowed empty strings (`""`) | Added `.min(1)` per tag in Zod schema |
| 10 | `getAllMemories()` unbounded — could timeout on large stores | Added default 1000-row cap |
| 11 | SQL comment said FTS index "only used when embedding populated" | Corrected; it's the ivfflat index that depends on embeddings |
| 12 | `type SC` declared mid-import block | Moved to after all imports |

### README gaps filled
| # | Gap |
|---|---|
| 13 | pgvector must be enabled in Supabase dashboard before migration |
| 14 | `~/.claude/settings.json` is correct Claude Code config path (not `mcp_settings.json`) |
| 15 | `vercel.json` needed `buildCommand` — Vercel won't run `tsc` automatically otherwise |
| 16 | Dead `execSync` import in sync script example |
| 17 | Windows stdio path example with backslashes and `node.exe` |
| 18 | MCP Inspector local testing instructions |

---

## Suggested Memory Keys to Seed

After deployment, seed these initial memories to make the server immediately useful:

```bash
# Conventions
memory_remember key="conventions/git-branches" content="..." tags=["convention"]
memory_remember key="conventions/commit-format" content="..." tags=["convention"]

# Active context
memory_remember key="context/stack" content="Vite, Open Props, Supabase, Vercel, Node 22, pnpm, WSL2 + Windows" tags=["context"]
memory_remember key="context/active-work" content="..." tags=["context"]
```

---

## Next Steps

- [ ] Apply Supabase migration (enable pgvector first)
- [ ] Deploy to Vercel; add env vars
- [ ] Wire `~/.claude/settings.json` on WSL2 and Windows
- [ ] Set up cron / Task Scheduler for snapshot sync
- [ ] Seed initial memory keys for conventions and active context
- [ ] **Future**: Add embedding generation (Voyage AI or OpenAI) to populate the `vector` column and upgrade `memory_search` to semantic similarity
