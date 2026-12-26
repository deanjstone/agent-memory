# agent-memory

Call sign: **mnemosyne**. Memory for coding agents: a shared memory server, the tools that feed it, and the hooks that keep a notes vault in step.

| Path | What it is |
|---|---|
| [`apps/memory-mcp`](apps/memory-mcp/README.md) | MCP memory server: a Cloudflare Worker and a stdio runtime over a Markdown vault |
| [`apps/x-mcp`](apps/x-mcp/README.md) | Read-only X bookmarks MCP server that writes chosen posts into the vault |
| [`apps/quick-capture`](apps/quick-capture/README.md) | Web app and server for capturing notes from a phone |
| [`config-hooks`](config-hooks/docs/config-hooks.md) | Harness hooks that sync, commit and consolidate the vault, with their bats tests |

## Develop

Each app is its own pnpm project. Work inside its folder:

```sh
cd apps/memory-mcp   # or apps/x-mcp, apps/quick-capture
pnpm install --frozen-lockfile
pnpm check
```

The hooks are tested with `bats tests` inside `config-hooks/`.

## Before you run it

`apps/quick-capture` has no sign-in of its own: anyone who can reach its port can write to your vault. Run it behind an access proxy or on a private network. Its public tree holds placeholders; set `CURATED_REPOS`, `LINKS_JSON` (and optionally `ICONS_DIR` or `MEMORY_MCP_ORIGIN`) in the host's `.env` before deploying (`deploy.sh` refuses to sync until required host config is valid).

## Deploy

A push to the `deploy` branch deploys only the apps whose files changed (`.github/workflows/deploy.yml`). The jobs run on self-hosted deploy runners, and each host reads its own secrets. Nothing deploys from `main` or from a pull request.

## Licence

Apache-2.0 (`LICENSE`). `apps/x-mcp` started from an MIT-licensed project: its `LICENSE-MIT` and `NOTICE` stay with it.
