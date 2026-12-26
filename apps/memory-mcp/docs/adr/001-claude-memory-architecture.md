# ADR-001: Cloud-Backed MCP Memory Server for Claude

**Status:** Accepted  
**Date:** 2026-05-09  
**Deciders:** Project owner  

---

## Context

Claude Code and Claude.ai have no built-in persistent memory across sessions. Each session starts cold, requiring the user to re-establish project context, conventions, and prior decisions manually.

The requirement was a memory system that:
- Survives across sessions and across Claude instances (Code, chat, future agents)
- Is accessible from two separate local environments (WSL2 and Windows)
- Has a cloud-authoritative source so both environments stay in sync
- Allows structured read/write from within Claude Code sessions
- Replicates locally for use even without network access

---

## Decision

Build a **TypeScript MCP server** backed by **Supabase**, deployed to **Vercel**, with a **cron-driven local markdown replica**.

---

## Alternatives Considered

### Alt 1: `mem0` managed memory service
- **Pros**: Managed, semantic search built-in, Claude integration exists
- **Cons**: Python-first SDK, external vendor dependency, cost at scale, no Supabase/Vercel synergy, adds a third party to the trust boundary for potentially sensitive context

### Alt 2: Private GitHub repo (`CLAUDE.md` only)
- **Pros**: Zero infrastructure, trivially synced via `git pull`
- **Cons**: Read-only from Claude's perspective (no structured write during sessions), no query capability, whole-file replacement on update, no tags/search

### Alt 3: `alexzhang13/rlm`
- **Rejected immediately**: It is a recursive inference library for LLM context management, not a memory persistence layer.

### Alt 4: Obsidian vault + iCloud sync
- **Pros**: Already in use for notes
- **Cons**: iCloud on WSL2 is unreliable; no API; Claude Code cannot write to it during sessions

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                   Cloud (Vercel + Supabase)              │
│                                                         │
│   POST /mcp (Bearer auth)                               │
│   ┌────────────────────┐     ┌────────────────────┐    │
│   │   MCP Server       │────▶│  Supabase postgres  │    │
│   │  (stateless HTTP)  │     │  memories table     │    │
│   └────────────────────┘     │  - tsvector FTS     │    │
│                               │  - pgvector (future)│    │
│                               └────────────────────┘    │
└─────────────────────────────────────────────────────────┘
         ▲                  ▲
         │ MCP stdio/HTTP   │ direct SQL (cron only)
         │                  │
┌────────┴──────┐   ┌───────┴──────────┐
│  Claude Code  │   │ sync-snapshot.mjs│
│  WSL2 / Win   │   │ (cron, 30 min)   │
└───────────────┘   └──────────────────┘
                            │
                    ~/.claude/memory-snapshot.md
                    (local markdown replica)
```

---

## Key Design Decisions

### 1. MCP as the integration layer

MCP (Model Context Protocol) is the native extension mechanism for Claude Code. Using it means:
- Claude Code can call `memory_remember` / `memory_search` naturally during sessions
- No wrapper scripts, no clipboard hacks, no context injection gymnastics
- The same server URL works from WSL2, Windows, and any future Claude agent

### 2. Supabase as storage backend

- Already in the operator's stack — no new vendor
- Postgres gives full SQL, ACID semantics, and `tsvector` full-text search at no extra cost
- `pgvector` extension is available for a future semantic search upgrade without migration
- Service role key provides simple, direct auth from the server; RLS blocks all other roles

### 3. Stateless HTTP transport for Vercel deployment

MCP supports stateful (SSE) and stateless (JSON) transport. Stateless was chosen because:
- Vercel serverless functions are inherently stateless — stateful sessions would require sticky routing
- `sessionIdGenerator: undefined` + `enableJsonResponse: true` creates a fresh transport per request, which is safe and scalable
- Simpler failure mode: each request is independent

### 4. Dual transport modes: stdio (local) and HTTP (remote)

- **stdio**: Zero latency, no auth overhead, best for daily driver use where the server runs locally alongside Claude Code
- **HTTP**: Single cloud instance shared between WSL2 and Windows without running a local server on both

The `TRANSPORT` env var switches modes; `index.ts` handles both via separate code paths. Vercel uses `api/mcp.ts` which imports the Express app without calling `listen()`.

### 5. Full-text search (tsvector) as primary; pgvector as upgrade path

`tsvector` FTS via `websearch_to_tsquery`:
- Zero cost — standard Postgres, no API calls
- Supports AND, OR, phrase, negation operators
- Sufficient for a personal memory store with hundreds of entries

`pgvector` column exists but is nullable — not populated until an embedding generation step is added. The `ivfflat` index is created immediately so there is no future migration to add it.

### 6. Cron sync bypasses MCP protocol

The `sync-snapshot.mjs` script writes a local `~/.claude/memory-snapshot.md` by querying Supabase directly with the JS client. **It does not use MCP JSON-RPC.** This was an explicit decision:

- MCP requires an `initialize` handshake before `tools/call`; implementing this in a cron script adds complexity for no benefit
- The cron script is a read-only consumer — it needs no MCP tool machinery, just the data
- Simpler, more debuggable, fewer moving parts

---

## Consequences

### Positive
- Any Claude instance with the MCP server wired can read and write memory during sessions
- WSL2 and Windows share a single Supabase project — memory is inherently in sync
- The local markdown replica means `~/.claude/memory-snapshot.md` can be loaded into any Claude.ai chat session as a context document
- Future semantic search requires only: populating the `embedding` column + changing one query in `searchMemories()`

### Negative / Trade-offs
- Requires a Supabase project (free tier is sufficient but it is an external service)
- Vercel cold starts add ~200–400ms latency on the first request after idle; stdio mode avoids this
- `SUPABASE_SERVICE_ROLE_KEY` must be kept secret — it bypasses all RLS. Treat it like a root password.
- `memory_snapshot` is capped at 1000 rows by default; very large stores need the cap raised manually

### Risks and Mitigations

| Risk | Mitigation |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` leaked | `.gitignore` excludes `.env`; key is set via `vercel env add`, never in `vercel.json` |
| Vercel function timeout on large snapshot | 1000-row cap in `getAllMemories()`; adjustable per need |
| MCP auth token brute-forced | 32-byte random hex token (`openssl rand -hex 32`); Vercel rate-limits by default |
| Supabase project deleted / data lost | Supabase provides daily backups on Pro tier; alternatively, `memory_snapshot` output can be committed to the GitHub sync repo as a fallback |

---

## Future Work

- **Semantic search**: Add a post-`remember` hook that calls an embedding API (Voyage AI or OpenAI) and stores the vector. Update `memory_search` to use cosine similarity via pgvector.
- **GitHub sync**: Have `sync-snapshot.mjs` commit the snapshot to a private repo so `CLAUDE.md` is also kept in version control.
- **Proactive injection**: Investigate hooking Claude Code's session start to auto-call `memory_list` for the `context` tag and prepend the result to the system prompt.
