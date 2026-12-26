# Scope — argus-memory-mcp

## Purpose

A cloud-backed MCP (Model Context Protocol) server that provides persistent memory across Claude Code sessions and environments. Solves the problem of Claude having no memory between conversations by storing key facts, project context, and user preferences in Supabase, accessible from any environment.

## What It Provides

Six MCP tools available in any Claude Code session:

| Tool | Purpose |
|---|---|
| `memory_remember` | Store or update a memory by key |
| `memory_recall` | Retrieve a memory by exact key |
| `memory_list` | List memories, optionally filtered by tag |
| `memory_search` | Full-text search across all memory content |
| `memory_forget` | Delete a memory |
| `memory_snapshot` | Export all memories as a grouped markdown document |

## Integration with Claude Code

- Configured as an MCP server in each environment's `settings.json` (managed by `claude-stack`)
- `PreCompact` hook calls `memory_snapshot` before context compression to preserve current state
- `SessionStart` hook loads recent context memories to seed each new session
- Local replica at `~/.claude/memory-snapshot.md` provides a read-only view without MCP

## Memory Key Conventions

```
project/<name>/<aspect>    Project-specific context and decisions
conventions/<topic>        Coding and workflow conventions
context/<aspect>           Environment and stack context
personal/<topic>           User preferences and identity
```

## Shared Across Environments

All three environments (WSL2, Oracle VM, Windows) connect to the same Supabase instance. A memory written in a WSL2 session is immediately visible in an Oracle VM session.

## Out of Scope

- Team or multi-user memory sharing
- Per-conversation memory (Claude's built-in context handles this)
- Replacing `CLAUDE.md` files (those remain the source of truth for project-specific instructions)
- Semantic/vector search (planned, not yet implemented)

## Deployment

- MCP server: `https://memory.example.com/mcp`
- Backend: Supabase project (postgres + pgvector)
- Source: `~/repos/agent-memory/apps/memory-mcp/`
