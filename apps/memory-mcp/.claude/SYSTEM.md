# memory-mcp — Architectural Constraints

This file is the permanent grounding document for Claude Code in this repository.
These rules are non-negotiable and must never be violated without explicit Director approval.

## Package Manager

- **pnpm only.** Never run `npm install` or `yarn`.
- All dependency changes must use `pnpm add` / `pnpm remove`.
- Build scripts approved in `pnpm-workspace.yaml` under `allowBuilds`.

## Transport Boundary

- `src/index.ts` is the **stdio** entry point — used by Claude Code locally.
- `src/worker.ts` is the **Cloudflare Workers** entry point — used by remote clients.
- Never mix transport concerns. The Supabase client in `src/services/supabase.ts` is shared;
  CF Worker bindings are injected via `setRemoteClient()` at request time.

## Data Layer

- All Supabase operations are in `src/services/supabase.ts`. No direct Supabase calls elsewhere.
- The `service_role` key bypasses RLS — never expose it; never log it.
- Tool input validation uses Zod schemas passed directly to `server.registerTool()`.

## Deploy Contract

- Stdio server: `pnpm run build` → compiled to `dist/index.js`; Claude Code runs it as a subprocess.
- CF Workers: `pnpm run deploy` (wrangler) — deploys the `src/worker.ts` endpoint.
- Never modify `wrangler.toml` without Director instruction.
- Supabase sync is one-way from CF Worker cron — never write to Supabase from multiple paths simultaneously.

## TypeScript

- All new files must be `.ts`. Never create `.js` source files.
- Constants (limits, keys) live in `src/constants.ts` — never hardcode in tool handlers.

## Director-Agent Workflow

- All non-trivial work begins with a GitHub issue — the issue is the source of truth, not a `.claude/tasks/` file. See `docs/agents/issue-tracker.md`.
- Claude writes the specification into the issue body under "## Specification", then appends its implementation plan under "## AI Implementation Plan" (files to create/modify/delete, step-by-step execution, risks) before writing any code.
- Claude summarises the plan in chat so the Director can review without opening the issue.
- Code execution is blocked until the Director provides explicit approval in chat.
- Claude executes, comments on the issue with the verification checklist and results, and closes it once the Director confirms the work is merged.
- Chat is the interface — the GitHub issue is the record.
- **Migration note (2026-07-17):** this repo's Director-Agent record moved from `.claude/tasks/task-NNN-*.md` files to GitHub issues, adopting Matt Pocock's skills convention in full rather than as a scoped exception. Task files created before this date remain as a historical archive; no new ones are created.
