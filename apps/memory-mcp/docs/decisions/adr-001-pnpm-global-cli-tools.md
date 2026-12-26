---
title: ADR-001 — pnpm Standard with Global CLI Tool Installs
status: superseded
superseded_by: docs/decisions/adr-008-pnpm-global-cli-tools.md (argus root)
date: 2026-07-09
context: cross-project package manager policy
---

# ADR-001: pnpm Standard with Global CLI Tool Installs

> **Superseded by [argus ADR-008](../../../../docs/decisions/adr-008-pnpm-global-cli-tools.md).**
> memory-mcp is part of the argus monorepo now, so the root ADR governs it. Kept as a historical
> record (#418).

## Context

mcp-memory already uses pnpm (`pnpm-lock.yaml`, `pnpm-workspace.yaml`) to build its stdio server and CF Workers deploy target. No prior ADR recorded the package manager choice. What was undecided: how dev-only CLI tools get installed.

## Decision

- App/server dependencies stay local via `pnpm install`. No change.
- CLI/dev tools without per-project version sensitivity install globally: `pnpm add -g <tool>`.
- pnpm remains the sole package manager for development; no npm/yarn.
- This is unrelated to how consumers invoke the published MCP server (e.g. via `npx`/`uvx`) — that distribution mechanism is unaffected.

## Rationale

- mcp-memory ships both a local stdio binary and a CF Worker; shared dev tooling installed globally avoids duplication across the two build targets.
- pnpm's global store dedupes content, so global installs add negligible disk cost.
- Matches the convention now applied across all active pnpm projects ([[argus ADR-008]]).

## Consequences

- New dev tooling defaults to global install unless a tool needs a pinned per-project version.
- Wrangler CLI and Worker-runtime-sensitive tooling stays a local devDependency if version drift could break deploys.
