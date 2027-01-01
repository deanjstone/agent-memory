# memory-mcp

Cloud-backed MCP memory server. Stores structured memories in Supabase; accessible from Claude Code (WSL2 + Windows) and Claude.ai chat.

It ships two things: a Cloudflare Worker (`memory.example.com`) and a stdio runtime installed on WSL2, the laptop and the homelab. See [Deploy and release](#deploy-and-release).

## Tools

| Tool | Description |
|---|---|
| `memory_remember` | Upsert a memory by key; optional `type` also writes the cairn disk mirror (stdio only). Appends a managed `## Links` section linking related memories (`related` + search suggestions, resolved only), source session (`session_id`, stdio `CLAUDE_CODE_SESSION_ID`, or remote `X-Session-Id`/`Mcp-Session-Id` header), and source issue/PR (`source_issue`, GitHub URL swapped for `../ISSUES/` once mirrored) while respecting the 5 KB cap ([details](docs/CONVENTIONS.md#source-and-related-links-links)). An update keeps the row's recorded session and source unless the caller passes new ones. `related_exact: true` writes only the given links, and `links_only: true` rewrites just the links of an existing memory (memory-mcp#154). A `preference` with `applies_to` is tagged `promotion-pending` and the reply hints to promote it into the instructions ([details](docs/CONVENTIONS.md#promotion-hint-promotion-pending-tag)). A **new** `preference` with same-topic preferences is refused until `replaces: [names]` or `replaces: "none"` says what it supersedes ([details](docs/CONVENTIONS.md#replacing-a-preference-replaces-param)) |
| `memory_recall` | Fetch by exact key (logged to the [recall log](#recall-log-memory-mcp20)) |
| `memory_search` | Full-text websearch across all memories (hits logged). Optional `neighbours` (0 to 5, default 0 = off) adds to each hit the pages it links to and the pages that link to it, by title, resolved by the same markdown link resolver as the graph (memory-mcp#114) |
| `memory_list` | List by recency, optionally filtered by tag (entries logged) |
| `memory_forget` | Delete by key (irreversible) |
| `memory_snapshot` | Export all memories as markdown |

---

## Diagrams

Architecture, a memory from call to vault file, and build and deploy, as static HTML/SVG: [`docs/diagrams/`](docs/diagrams/README.md).

---

## Setup

### 1. Supabase

#### 1a. Enable the pgvector extension

**This must be done before running the migration**, or the `create extension` statement will fail.

In the Supabase dashboard: **Database → Extensions → Search "vector" → Enable**.

#### 1b. Apply the migration

Option A — Supabase CLI (requires a linked project):
```bash
supabase link --project-ref YOUR_PROJECT_REF
supabase db push
```

Option B — direct psql:
```bash
psql "postgresql://postgres:YOUR_DB_PASSWORD@db.YOUR_PROJECT_REF.supabase.co:5432/postgres" \
  -f supabase/migrations/001_memories.sql
```

Option C — paste into the Supabase SQL editor (Dashboard → SQL Editor → New query).

For an existing project, apply each unapplied file in `supabase/migrations/` in numeric order;
`supabase db push` applies the checked-in migrations, including lifecycle fields from migration `011`.

#### 1c. Copy credentials

From **Project Settings → API**:
- `SUPABASE_URL` — the Project URL (e.g. `https://abcxyz.supabase.co`)
- `SUPABASE_SERVICE_ROLE_KEY` — the **service_role** secret (not the anon key)

To run the stdio server or a script by hand, copy [`.env.example`](.env.example) to `.env` (gitignored) and fill
those placeholders:

```bash
cp .env.example .env
```

On a deployed machine nobody fills it: `deploy.sh fetch-install` renders `.env` from Bitwarden Secrets Manager
(see [Secrets](#secrets)).

---

### 2. Install and build

```bash
pnpm install
pnpm build        # outputs to dist/
pnpm check        # the local check CI runs: typecheck, lint, build, reindex smoke test, unit tests
```

`pnpm check` prints `check: pass <short sha>` on success. The tests start workerd, so on a small
machine run `CHECK_VITEST_ARGS=--maxWorkers=1 pnpm check`.
The script resolves the repo root from its own path, so `bash /path/to/memory-mcp/scripts/check.sh`
checks this tree from any directory (another repo's pre-push gate calls it that way). The gate takes the host-wide heavy lock (argus-config/1506): `scripts/check.sh` re-runs itself through `scripts/heavy-lock.sh`, so only one full check runs at a time on a host, whichever thread or CI job starts it, and it also waits while memory `some avg60` is 10 or more. A queued run prints `waiting for the host lock` and starts when the holder ends; it exits 75 without running once `HEAVY_LOCK_TIMEOUT` (3600 s) passes. `scripts/heavy-lock.sh` and `scripts/heavy-lock.lock` are vendored byte-for-byte from argus-config (its `scripts/sync-heavy-lock.sh` rewrites both; never edit them here), and `test/node/heavy-lock.test.ts` fails on a copy that no longer matches its lock.

### Lint

Oxlint is the only lint tool here. `pnpm lint` runs `oxlint --type-aware .` with
[`oxlint.config.ts`](oxlint.config.ts) (`oxlint`, `@oxlint/plugins` and `oxlint-tsgolint` are pinned in
`package.json`, the versions the other repos use), and `pnpm check` runs it as step 2 of 5, right after the
typecheck, so CI runs it too (the CI job's name, `Check (typecheck, build, smoke test, unit tests)`, predates the
lint step and is kept so the run's name stays stable). Rules:

- `typescript/no-floating-promises`, `anti-slop/no-chained-type-assertions`, `anti-slop/no-widen-then-assert` and
  `anti-slop/no-conditional-empty-object-spread` at `error`.
- `anti-slop/no-module-mocking` at `warn`, in tests only. It reports the three `vi.mock` calls in
  `test/node/stdioImportTools.test.ts`; a warning does not fail `pnpm lint`.

The anti-slop rules are a four-rule subset of [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) vendored in
`tools/oxlint/anti-slop/`, byte-identical to the copy in myargus (`test/node/oxlintWiring.test.ts` pins every file's
git blob SHA). The directory is not linted; [`UPSTREAM.md`](tools/oxlint/anti-slop/UPSTREAM.md) records the commit and
the one local change. Do not edit those files here: fix a rule upstream, or bump all repos' copies together.

The README guard ([`readme-guard.yml`](.github/workflows/readme-guard.yml), logic in
[`.github/scripts/readme-guard.sh`](.github/scripts/readme-guard.sh), vendored from
argus-config/1147) runs on every push to `main` and pull request. It
fails a push that changes `package.json` scripts or `bin`, a workflow, a deploy or install script, an env template or
a CLI entry point without touching a README, unless a commit message carries `README: not needed because <reason>`.
It runs on GitHub-hosted `ubuntu-latest`, off the homelab CI pool
(memory-mcp#196).
Change the script in argus-config and re-copy it; do not edit it here.

---

### 3. Deploy to Cloudflare Workers

The Worker deploys when the owner promotes a commit to `deploy` (see [Deploy and release](#deploy-and-release));
the commands below are the one-off secret setup and the break-glass path. Routes and zone are bound in `wrangler.jsonc` through the placeholders `@@MEMORY_MCP_WORKER_ROUTE@@` and `@@MEMORY_MCP_ZONE_NAME@@`. Secrets are set via `wrangler secret put`, never committed. `wrangler.jsonc` holds no private value: its D1 `database_id`, route and zone are placeholders that `scripts/render-wrangler.ts` fills from the environment or the config repo's link registry (and, for the D1 id, Secrets Manager) into the gitignored `wrangler.deploy.jsonc` that `pnpm run deploy` and `pnpm run db:migrate` pass to wrangler with `--config` (see [Secrets](#secrets)):

```bash
wrangler secret put SUPABASE_URL
wrangler secret put SUPABASE_SERVICE_ROLE_KEY
wrangler secret put MCP_AUTH_TOKEN    # generate: openssl rand -hex 32
wrangler secret put MCP_READ_TOKEN    # optional, browser clients; a different openssl rand -hex 32
wrangler secret put MCP_WRITE_TOKEN   # optional, capture hosts (memory_remember only); a different openssl rand -hex 32

pnpm run deploy                       # break-glass: renders wrangler.deploy.jsonc, then wrangler deploy --config it
```

Your MCP endpoint: `https://memory.example.com/mcp`
Health check (no auth): `https://memory.example.com/health`

> **Note**: `MCP_AUTH_TOKEN` is required for remote deployments. If unset, `/mcp`,
> `/authorize` and `/api` all fail closed with 503 (argus#792). The stdio server is
> unaffected: it has no network exposure and no auth.

**Local `wrangler dev`:** put `MCP_AUTH_TOKEN=<any value>` in a gitignored `.dev.vars` and
send it as the bearer. To run `/mcp` with no auth at all, put
`MCP_DEV_ALLOW_UNAUTHENTICATED=1` in `.dev.vars` instead. That opt-in is honoured only
when `MCP_AUTH_TOKEN` is unset **and** the request host is loopback (`localhost`,
`127.0.0.1`, `[::1]`), so it does nothing on a deployed route. Never add it to
`wrangler.jsonc` `vars`; `test/node/wranglerConfig.test.ts` fails if a committed wrangler
config mentions it.

**Read-only token (argus#877).** `MCP_READ_TOKEN` is a second bearer for browser clients
that keep their token in `localStorage` (the knowledge app at `example.com/knowledge/`). It
authorises `POST /api/listMemories`, `POST /api/searchMemories`, `POST /api/getMemoryByKey` (the Memory map reads a body through it, argus#1049) and `GET /api/graph` only: every other
`/api` route answers 403, `/mcp` answers 401, and `/authorize` ignores it. Unset or
empty, the read tier is off and no bearer matches it. With `MCP_AUTH_TOKEN` unset the
whole `/api` still returns 503, read token or not. `MCP_AUTH_TOKEN` keeps every route.

The store-to-files reconciler uses `POST /api/stampSourceIfUnchanged` with the full token to
add a default provenance tag only when the row's `updated_at` still matches its read snapshot.
A stale snapshot gets 404 and is retried on a later reconcile; the operation never writes
memory content.

**Write-only token (memory-mcp#9).** `MCP_WRITE_TOKEN` is a third bearer for a host that
only captures, such as homelab quick-capture storing a `vault: context` note
(quick-capture/17 (quick-capture#17)). On `POST /mcp` it may
complete the MCP handshake (`initialize`, `ping`, `notifications/*`), `tools/list`, and
`tools/call` of `memory_remember`. Every other tool (`memory_recall`, `memory_search`,
`memory_list`, `memory_snapshot`, `memory_forget`), every other MCP method, a batch holding
any such message and a body that is not JSON answer 403 before the handler runs. `/api`
answers 401 and `/authorize` ignores it. So a leak cannot read or delete the store; it can
still write or overwrite a memory by key, as `memory_remember` does for any caller. The
Secrets Manager key is `memory-mcp-write-token` (the same value the capture host sends as its
bearer). Unset or empty, the tier is off and no bearer matches it. A value equal to
`MCP_AUTH_TOKEN` is treated as the full token. With `MCP_AUTH_TOKEN` unset `/mcp` still
returns 503.

---

### Where each env var lives

| Var | Local stdio (`.env` / MCP config `env`) | CF Workers (`wrangler secret put`) | Rotate by |
|---|---|---|---|
| `SUPABASE_URL` | Yes — plaintext, not a secret | Yes | Rarely changes; only on project migration |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Yes | Supabase dashboard → generate new key → update both places (see rotation procedure below) |
| `MCP_AUTH_TOKEN` | Not needed (stdio has no network exposure, auth is skipped) | Yes | `openssl rand -hex 32` → `wrangler secret put MCP_AUTH_TOKEN` → update every client's `Authorization: Bearer` header; OAuth grants revoke themselves, so OAuth clients sign in again (see OAuth below) |
| `MCP_READ_TOKEN` | Not used | Optional | `openssl rand -hex 32` (never the same value as `MCP_AUTH_TOKEN`) → `wrangler secret put MCP_READ_TOKEN` → update the browser clients. Not tied to OAuth grants |
| `MCP_WRITE_TOKEN` | Not used | Optional | `openssl rand -hex 32` (never the same value as `MCP_AUTH_TOKEN` or `MCP_READ_TOKEN`), kept in Secrets Manager as `memory-mcp-write-token` → `wrangler secret put MCP_WRITE_TOKEN` → update the capture host's bearer. Not tied to OAuth grants |
| `CAIRN_VAULT_PATH` | No — defaults to `~/cairn` | Not used (stdio-only feature) | N/A |
| `AI_GATEWAY_ID` | Not used | Optional plain `vars` entry in `wrangler.jsonc`, not a secret | Set it to the AI Gateway id (argus#1056) to route the Workers AI embedding calls through that gateway, with a 30-day response cache and `app: memory-mcp` metadata. Unset or blank calls Workers AI directly |

On a deployed machine the stdio `.env` is rendered from Secrets Manager, not edited by hand ([What `fetch-install` writes](#what-fetch-install-writes-into-env)). Local stdio and the CF Worker are independent deployments with independently-set values — updating one does not update the other. Check current CF Worker secret names (not values) with:

```bash
npx wrangler secret list
```

---

## Wiring Claude Code

Claude Code's global config file is `~/.claude/settings.json` (WSL2/Linux/macOS)
or `%USERPROFILE%\.claude\settings.json` (Windows). Add the `mcpServers` key inside it.

### Remote (Cloudflare Workers) — identical config on both WSL2 and Windows

```json
{
  "mcpServers": {
    "memory": {
      "url": "https://memory.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_AUTH_TOKEN"
      }
    }
  }
}
```

### Remote via OAuth — claude.ai Connectors

The Worker is also an OAuth 2.1 authorization server (argus#701), so clients that can't
send a static header — claude.ai's Connectors UI on web and mobile — can add
`https://memory.example.com/mcp` as a custom connector. The client discovers
`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`,
registers itself at `/register` (RFC 7591), and sends you to `/authorize`, where you
sign in by pasting `MCP_AUTH_TOKEN`. That paste is the only way a grant is created.

| Endpoint | Purpose |
|---|---|
| `/.well-known/oauth-authorization-server` | RFC 8414 metadata (S256-only PKCE) |
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 metadata for `/mcp` |
| `/register` | Dynamic client registration; `POST` limited to 10 per IP per hour |
| `/authorize` | Owner sign-in; fails closed with 503 if `MCP_AUTH_TOKEN` is unset; `POST` limited to 10 per IP per 10 minutes |
| `/mcp` | MCP, behind an OAuth access token or the static bearer; fails closed with 503 if `MCP_AUTH_TOKEN` is unset, OAuth tokens included |
| `/token` | Code exchange (PKCE required), refresh, revocation |

Over a limit, a route returns 429 with `Retry-After` (argus#791). An IPv6 caller counts as
its /64. A registered client nobody signs in with expires after 1 hour, and at most 50 can
be pending at once; `/register` returns 429 past that cap until the oldest expires. The
counters live in the `oauth_rate_limit` D1 table (`migrations/0006_oauth_rate_limit.sql`).
`/token`, `/mcp` and `GET /authorize` are not limited.

Access tokens last 1 hour, refresh tokens 30 days, registrations 90 days once signed in. Grants and
token hashes live in the `oauth_kv` D1 table (`migrations/0005_oauth_kv.sql`), applied by
the deploy workflow, so there is nothing to provision. The static bearer above keeps
working unchanged, and the `/api` data plane accepts only the static bearer, never an
OAuth token.

The routes are in `src/oauth/` behind one factory, `createOAuthWorker()`, which knows
nothing about memories. A second Worker can import it with its own MCP handler, D1
database and owner credential (argus#123).

Rotating `MCP_AUTH_TOKEN` revokes every OAuth grant (argus#790). Each grant carries a
fingerprint of the token it was signed in with: the first 16 hex characters of
HMAC-SHA256(token, `"grant-fingerprint"`), never the token itself, inside the provider's
encrypted grant props. A grant whose fingerprint does not match the current token is
refused and revoked on first use: an access token at `/mcp` gets 401 `invalid_token` with
the `resource_metadata` challenge, a refresh token or code at `/token` gets 400
`invalid_grant`. Revoked grants stay revoked if the old token is ever restored. Grants
issued before argus#790 have no fingerprint and are treated as revoked.

To rotate:

1. `openssl rand -hex 32`, store it in the Bitwarden item `memory-mcp MCP_AUTH_TOKEN`.
2. `wrangler secret put MCP_AUTH_TOKEN` with the new value.
3. Update every static-bearer client's `Authorization: Bearer` header.
4. Reconnect each OAuth client (claude.ai Connectors) and sign in with the new token.
   Nothing needs deleting from `oauth_kv`.

### Local stdio — WSL2

Fastest option; no auth token needed; no network round-trip.

**In this argus setup**, Claude Code execs a launch script rather than `node` directly:

```json
{
  "mcpServers": {
    "memory": {
      "command": "bash",
      "args": ["/home/YOUR_USER/.argus/hooks/mcp-memory-launch.sh"]
    }
  }
}
```

`mcp-memory-launch.sh` (in `argus-config`, reachable at
`~/.argus/hooks/` because that directory is a symlink into it) execs the separately-deployed
runtime at `~/.argus/argus-context-mcp-server/dist/index.js` and sources its `.env` from the same
directory — so no credentials appear in `settings.json`.

That runtime is not this checkout. It is installed from a published GitHub Release by
`deploy.sh fetch-install`, which a systemd user timer runs daily:

```
the owner promotes a commit: `deploy` is fast-forwarded to it
  → deploy.yml (GitHub Actions) publishes a `memory-mcp-<sha>` Release of this repo with a dist tarball
  → deploy.yml's host install jobs move ~/repos/agent-memory to origin/deploy, run
    `deploy.sh install-units <env>` and `deploy.sh fetch-install` on each host
  → deploy.sh fetch-install installs it and writes ~/.argus/argus-context-mcp-server/.deployed-version
  → memory-mcp-fetch-install.timer also fires daily and catches the same release
```

A SessionStart hook (`mcp-memory-staleness.sh`) warns when that marker falls behind the newest
release. To update immediately instead of waiting for the timer:

```bash
systemctl --user start memory-mcp-fetch-install.service   # then restart Claude Code
```

### What `fetch-install` writes into `.env`

`fetch-install` renders the runtime `.env` (mode 600, written beside the target and renamed into
place) from [`.env.example`](.env.example) with argus-config's shared helper,
`~/repos/config/scripts/render-env.sh` (`~/repos/argus-config/...` while the repo has its old name), reading each Secrets Manager key by name, never by a pinned
secret id: `MEMORY_MCP_SUPABASE_URL` and `MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY` always, `MEMORY_MCP_WORKER_TOKEN`
when it exists (below). It fails closed before the release is extracted: a key that is missing, empty or
present twice, or a helper that is not installed, writes nothing, names the key (never a value) and leaves
the old `.env` as it was. The values are single-quoted in `.env`, so `set -a; . .env` reads them back intact.
Non-private lines follow them: `OLLAMA_HOST=http://localhost:11434`, and `MEMORY_WORKER_URL` when the worker
token is set. If the machine's token reads more than one
project, set `BWS_PROJECT_ID` to the project that holds the keys (`personal-machine-secrets`).

### Worker cutover switch

`fetch-install` installs the newest release whose commit the `deploy` branch contains, not the
newest release (argus-config#519). Releases are published from the promotion itself, so the
newest one is normally the one on `deploy`. `fetch-install memory-mcp-<sha>` names one and is
refused unless it is that release; with no `deploy` branch it exits 1. It reads this repo's
(`deanjstone/agent-memory`) releases and deploy branch, not argus's.

`fetch-install` also decides which backend the stdio server and the runtime scripts use. When
the Secrets Manager secret keyed `MEMORY_MCP_WORKER_TOKEN` exists and is non-blank, it appends
`MEMORY_WORKER_URL=https://memory.example.com` and `MEMORY_WORKER_TOKEN` to `.env`, which moves
them to the Worker (argus#704). With no secret, or a blank one, `.env` stays on Supabase.

`fetch-install` only rewrites `.env` when it installs a release, so a secret change waits for
the next release unless you force a reinstall on each machine:

```bash
set -a; source ~/.bws_token; set +a
bash ~/repos/agent-memory/apps/memory-mcp/deploy.sh fetch-install --force   # then restart Claude Code
```

Rollback is the same command after blanking or deleting the secret.

#### Windows

Windows has no bash and no `bws`, so `fetch-install.ps1` (PowerShell 7) does the same job for the
Claude Code `claude-memory` entry in `%USERPROFILE%\.claude.json`. The Windows entry is a remote
`http` server at `https://memory.example.com/mcp`, so the script sets its `headers.Authorization`
to `Bearer <MEMORY_MCP_WORKER_TOKEN>`; for a `stdio` entry it sets `env.MEMORY_WORKER_URL` and
`env.MEMORY_WORKER_TOKEN` instead. It reads the token with `bws` when that is on `PATH`, otherwise
through WSL2 (`~/.bws_token`), and never prints it.

Close Claude Code first (it rewrites `.claude.json` while running), then:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File fetch-install.ps1 -DryRun   # preview, writes nothing
pwsh -NoProfile -ExecutionPolicy Bypass -File fetch-install.ps1           # apply
pwsh -NoProfile -ExecutionPolicy Bypass -File fetch-install.ps1 -Remove   # roll back
```

Re-running when the config is already right changes nothing. The first change saves the previous
entry beside the config as `.claude.json.claude-memory.before-worker.json` (it holds the old
credential); `-Remove` restores it and deletes the file. Restart Claude Code afterwards and smoke
test `memory_recall` and `memory_search`. `test/node/fetchInstallPs.test.ts` runs the script under
`pwsh` against a scratch config with a stubbed `bws`, and skips where there is no `pwsh`.

<details>
<summary>Not using the argus setup? Point Claude Code straight at a local build.</summary>

Run `pnpm run build` in this checkout and wire `dist/index.js` directly. You supply the
environment yourself, since there is no deployed `.env` to source:

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["/path/to/this/checkout/dist/index.js"],
      "env": {
        "SUPABASE_URL": "https://abcxyz.supabase.co",
        "SUPABASE_SERVICE_ROLE_KEY": "your-service-role-key"
      }
    }
  }
}
```

</details>

### Local stdio — Windows

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["C:\\Users\\YOUR_USER\\argus-memory-mcp\\dist\\index.js"],
      "env": {
        "SUPABASE_URL": "https://abcxyz.supabase.co",
        "SUPABASE_SERVICE_ROLE_KEY": "your-service-role-key"
      }
    }
  }
}
```

> Both WSL2 and Windows stdio instances talk to the **same Supabase project**, so memory is shared automatically.

---


## First-prompt list and its pins (memory-mcp#116)

The `UserPromptSubmit` hook `scripts/list-memories-first-prompt.mjs` shows up to 20 memories on a session's first prompt, in
this order: the `critical`-tagged memories (always shown), then the **pinned** set, then the most recently updated.

- **Pins live in `scripts/first-prompt-pins.json`.** Each pin is `{ "key": "<memory key>", "why": "<the evidence>" }`. Edit the
  list to change the pins; no code change. A key the store does not have is skipped. Each `why` names the recall-log
  evidence the pin came from. Review a pin change like any other change to this repo. The public tree ships example pins;
  a host's installed runtime keeps its own pins file across `deploy.sh fetch-install` upgrades.
- **Fallback.** A pins file that cannot be read or parsed, or a failed pins query, shows recent memories only (plus critical),
  and the hook prints one stderr line saying so.
- **Selection** is `scripts/first-prompt-selection.mjs`: a memory is shown once, in the first section that takes it, and the
  total never goes over 20. Rows whose `status` is `stale`, `superseded` or `deprecated`, or whose
  `stale_after` date has passed, are left out of every section.
- **Packaging.** The release tarball ships `scripts/first-prompt-pins.json` next to the `.mjs` hooks, so the installed hook reads
  the same file.

## Recall log (memory-mcp#20)

Each time a memory reaches a session, one event is logged with the session id, so the memory viewer can show
"recalled in" for every memory and the surfacing audit can see what actually reaches a session. It lives in the
Worker's D1 table `recall_events` (migration `0008_recall_events.sql`), not in the vault, so it adds no git writer;
`memory_remember`, the mirror and the memory files are untouched.

| Event `kind` | Logged by |
|---|---|
| `recall` | `memory_recall`, one event for the key it returned (a missing key logs nothing) |
| `search_hit` | `memory_search`, one event per memory returned |
| `list` | `memory_list`, one event per memory returned |
| `first_prompt_list` | `scripts/list-memories-first-prompt.mjs`, one event per memory it lists on a session's first prompt |
| `session_start_injection` | reserved: no SessionStart hook injects memories today. `sync-files-to-supabase.ts` only syncs files to the store, so it logs nothing |

- **Session id.** The stdio server reads `CLAUDE_CODE_SESSION_ID` from its environment on each call (Claude Code starts one
  stdio server per session); the hook reads `session_id` from its payload. A call with no session id logs nothing. The Worker's
  own `/mcp` (claude.ai) has no Claude Code session and logs nothing. A `/clear` inside one session keeps the server's
  original id until Claude Code restarts it.
- **Never in the way.** The tools log fire-and-forget and a failed write only prints a stderr line; the hook gives the Worker
  3 s and ignores a failure. The Supabase fallback keeps no log (logging is a no-op there, and a query throws).
- **Retention.** 180 days (`RECALL_EVENT_RETENTION_DAYS`). Each logged batch deletes older rows, so there is no scheduled job.
  Events carry the memory's key and outlive a forgotten memory. `occurred_at` is stamped by the Worker when the event is logged.
- **Query.** `POST /api/recallEvents` with the full `MCP_AUTH_TOKEN` (the read-only token gets 403: the log names sessions).
  The body is optional filters `memory_key`, `session_id`, `kind`, `since` (ISO) and `limit` (default 1000, max 5000), and the
  answer is `{ "usage": [...] }`, one row per memory and session, most recently used first:
  `{ memory_key, session_id, count, first_at, last_at, kinds }`.
  - Sessions that used memory X: `{"memory_key":"x"}`. Memories used in session Y: `{"session_id":"y"}`. The viewer's whole
    export: `{}` (or `{"since":"..."}`).
  - From stdio the same two calls are `queryRecallEvents` and `logRecallEvents` on the `MemoryService`.
- **Deploy.** The `deploy` workflow applies D1 migrations before it deploys the Worker, so the table arrives with the owner's
  next promotion; the stdio release arrives by the daily `fetch-install`. Before the table exists the log routes fail, and the
  tools and hook only print the failure, so nothing else breaks. Events accrue from the first session after both are live.

---

## Markdown links in memory bodies (argus#1128)

The vault uses file-relative markdown links, `[text](../SESSIONS/x.md)` (context#426; the vault's
conversion is context#432). memory-mcp never writes a link itself: a memory's links are whatever the
caller put in `content`, mirrored byte for byte. Since Cairn rename phase 5, only the markdown form
is accepted:

- **`GET /api/graph` reads markdown links** (`[text](path/name.md#anchor)`, resolved by file name).
  A wikilink is not a link edge. An image, a URL and a link to a non-memory page count as references
  that do not resolve.
- **The reconciler and `memory_remember` reject wikilinks.** A page whose body still carries the old
  `[[name]]` form is held out of the commit (`reason: "wikilink"`) and the `memory_remember` reply
  warns at the write, so the writer rewrites it as a markdown link.
- **`scripts/repoint-store-markdown-links.ts`** rewrites any `[[` still in `memories.content` to the
  markdown form. The dry run is the default, read-only (every non-GET request is refused in-process)
  and prints counts, never row text.

  ```bash
  pnpm run build:scripts
  SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node dist/scripts/repoint-store-markdown-links.js --dry-run
  SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node dist/scripts/repoint-store-markdown-links.js --apply
  ```

  It replaces the one-off v1 repoint of argus#514. Untyped rows (sessions, legacy keys) are counted but
  never rewritten.

## Local replica sync (deprecated — not wired up)

`scripts/sync-snapshot.ts` (compiled to `dist/scripts/sync-snapshot.js`, run via `pnpm run sync-snapshot`) fetches memories directly from Supabase and writes
`~/.claude/memory-snapshot.md`. It bypasses the MCP server entirely.

### One-off run

```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... pnpm run sync-snapshot
```

Or create `scripts/.env` (gitignored) with the two vars and run without arguments.

### Override destination

```bash
SNAPSHOT_DEST=/custom/path/memory.md pnpm run sync-snapshot
```

---

## Local testing before deploying

```bash
# Install MCP Inspector
pnpm add -g @modelcontextprotocol/inspector

# Test in stdio mode
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  npx @modelcontextprotocol/inspector node dist/index.js

# Test in HTTP mode
TRANSPORT=http SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node dist/index.js &
npx @modelcontextprotocol/inspector http://localhost:3000/mcp
```

---

## Rotating the Supabase service_role key

If `SUPABASE_SERVICE_ROLE_KEY` is compromised (leaked in a log, committed by mistake, exposed in a shared prompt), rotate it immediately — this key bypasses Row Level Security and has full read/write on every table.

1. **Generate a new key**: Supabase dashboard → your project → **Project Settings → API → service_role** → **Reset**. This immediately invalidates the old key.
2. **Update the CF Worker**:
   ```bash
   wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   pnpm run deploy        # renders wrangler.deploy.jsonc first; a bare `wrangler deploy` would bind the D1 placeholder
   ```
   Then set the new value in Secrets Manager, in the project `personal-machine-secrets`, under both `SUPABASE_SERVICE_ROLE_KEY` and `MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY`, and run `bash ~/repos/agent-memory/apps/memory-mcp/deploy.sh fetch-install --force` on each machine to rewrite its `.env`.
3. **Update every local stdio config** using the old key — WSL2 `~/.claude/settings.json` and Windows `%USERPROFILE%\.claude\settings.json` (see [Wiring Claude Code](#wiring-claude-code)).
4. **Update `scripts/.env`** if used for [local replica sync](#local-replica-sync).
5. **Verify**: run a `memory_recall` from each wired client (remote + WSL2 stdio + Windows stdio) to confirm the new key works everywhere before considering rotation complete.

Old key is invalidated at step 1 — treat steps 2-4 as urgent, not leisurely, since remote/local access breaks the moment the dashboard reset happens.

---

## Memory-writing conventions

What gets saved as a memory, how each of the eight types (`fact`/`preference`/`pattern`/`decision`/`tension`/`question`/`methodology`/`reference`) is structured, what NOT to save, and how recall/verification should work — see [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md). That doc is the canonical spec; this section only covers key naming.

## cairn disk mirror (stdio only)

Passing an optional `type` (one of the eight in [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md#types-of-memory)) to `memory_remember` also writes a mirror file to `~/cairn/MEMORY/<type>_<slug>.md` with its `topics:` in the frontmatter (see [ADR-009](docs/decisions/adr-009-flat-memory-topics-frontmatter.md)), committed and pushed directly to `main` in that repo (`CAIRN_VAULT_PATH`, default `~/cairn`). `memory_forget` removes both when the deleted row had a `type`, locating the file by its frontmatter `name` (the derived name, then the store key) so it is still found after being moved. The page goes before the store row, and a refused or failed mirror delete keeps the row and returns an error with `mirror_status: failed` (argus#376). This only runs on the local stdio transport — the CF Workers deployment has no filesystem access and never enables it. Omitting `type` keeps the old Supabase-only behavior. See [ADR-002](docs/decisions/adr-002-mcp-dual-write-path.md) for the full design, including the write-lock mechanics that serialize concurrent stdio sessions.

**Deferring the mirror for a bulk write** (agent-memory#31). A caller that writes many memories in one run can pass `defer_mirror: true` with `type` on a new key that has no vault page yet, without `description`, `reason` or `replaces`: the row is stored as usual, the per-call mirror commit is skipped, and the reply carries `mirror_status: "deferred"`. The rows are then mirrored by the store→files reconciler in one batched commit (one lock, one gate check, one push) instead of one commit per memory; the reconciler's gate and conflict checks are the ones it always runs. Other writes still mirror synchronously (the reply then carries the real status, not `deferred`), because the store has no column for the previous body hash, `description` or `reason`, and the reconciler refuses a page that disagrees with the store as `diverged`. A deferred page derives its description from the body's first line and its topic hubs are refreshed by the next `vault-maintain` run rather than in the reconciler commit. A link to a row deferred earlier in the same server session is kept (the reconciler holds the page if that target is refused, and retries until it lands); a link to any other page-less row is dropped as before. If no reconciler run follows immediately the store still holds every row, and the reconciler timer replays typed rows from its durable marker; a deferred row whose page cannot be written is recorded as a conflict and retried every run.

Every mirror write, and every reconciler run, holds the machine-wide kb git lock — `${KB_GIT_LOCK:-~/.argus/kb-git.lock}`, taken with flock(2) — for the two steps that touch the live vault: the fetch and the scratch worktree entry, and then the worktree cleanup and the reveal. It is the same lock kb-sync and the homelab runners take, so none of them can run git in the live vault in the middle of either (context#209). The write itself — staging, the vault check, commit and push — happens in a scratch worktree no other writer can see, with the lock released, so a `memory_remember` no longer waits behind a reconciler batch for its whole lock share (memory-mcp#148). `memory_remember`/`memory_forget` wait for it for at most 90s per hold, and never longer than 65% of their 85s deadline each (see below), then fail with an error naming the lockfile and the last recorded holder; the reconciler waits up to 300s. Concurrent writes that race on origin replay their commit onto the winner and retry, up to five attempts. This needs `flock(1)` (util-linux) on PATH; without it the mirror write fails rather than writing unlocked.

**Closed topic list** (memory-mcp#117, context#522). On stdio, `memory_remember` reads the vault's `docs/memory-topic-list.md` on demand (never copied into this repo) and refuses any caller-supplied `topic` not on that list with an error naming the closest valid topics — writing nothing and creating no stub hub. Reconciler writes, direct mirror writes, and `memory_remember` updates that omit `topic` keep working with existing memories' old topics until the re-tag is done.

**Splits the hub it tips over its cap** (context#445). `memory_remember` regenerates the hubs it touches with `scripts/generate_topic_hubs.py --apply --split --only <touched topics and their parents>`: a hub the new link pushes past the 3 KB cap is split into sub-hubs in the same commit, the memories that move are re-tagged in their own `topics:` (those files ride the same commit), and any other over-cap hub is left to the nightly run. A hub with no shared word to name a sub-topic stays over and the write carries a warning. A vault checkout whose generator lacks `--only` is regenerated without the split.

**Two false failures a mirror write no longer reports** (memory-mcp#28). A split can re-tag the page just written (its `topics:` changes, for example `ci-other` to `ci-other-5`), so `memory_remember` re-reads the page after the hub step and checks it against that, when it differs from what was staged in `topics:` alone; any other difference is still `verification failed`. The same check runs after the push-race rebase too: a replay that comes through clean but leaves another writer's re-tag on the page (a hub split that rewrote its `topics:`) is adopted as well, since that page is what was pushed (memory-mcp#112). A push that loses a race and whose replay onto the winner's commit conflicts (the same page added by another writer, such as the reconciler) no longer ends in `could not rebase the mirror commit`: the write is redone once from a fresh `origin/main` (fetch, new scratch tree, stage, hubs, commit, gate, push). A page the winner already added with the same body stages as no change and counts as published. `memory_forget` is redone the same way. A second conflict is returned as the error.

**A mirror write always answers, and says where the time went** (memory-mcp#23). On homelab a `memory_remember` once gave no answer inside the caller's 120s for several calls in a row, and nothing named the slow step. Now `memory_remember`/`memory_forget` give the mirror an 85s deadline (`MIRROR_DEADLINE_SECONDS`) and the Worker call before it 25s (`STORE_CALL_TIMEOUT_MS`), so the pair stays under 120s. Every git network command is capped at 60s and every other git command at 120s, each also cut to what is left of the deadline; a command runs in its own session with `GIT_TERMINAL_PROMPT=0`, so a push waiting on credentials is killed rather than waiting on a terminal. A timeout returns `mirror_status: failed` naming the step. A write that gives up after its commit exists (a push killed on the deadline, a connection dropped once the remote took the ref) is settled from where the commit is, not from the step that failed (memory-mcp#21): the write fetches `origin/main` and, when the commit is reachable from it, answers `written` with a note saying which step gave up; otherwise `failed`, naming the step, git's stderr and whether the commit is not on `origin/main` or could not be checked (the store holds the memory and the reconciler mirrors it again). Concurrent writes no longer take turns: each publishes from its own scratch worktree and one that loses the push race replays onto the winner and retries. A reveal that cannot finish is a `revealWarning`, never a failure. Every step writes a `memory-mcp: mirror phase=<name> start` line and a `… done ms=<n> outcome=<ok|failed|timed-out>` line to stderr (`lock-wait`, `fetch`, `worktree`, `stage`, `hubs`, `commit`, `gate`, `push`, `refetch`, `rebase`, `cleanup`, `reveal`), so the last `start` with no `done` in the journal is the phase that hung. The reconciler and reindex run under no deadline (their whole-store Worker reads get 300s).

**Gated on the vault's check** (memory-mcp#5, argus-config#1020). The vault's CI skips a push whose commit is a `memory: … via …` one, so nothing else checks these pushes. Before every push attempt (and again after a rebase onto another writer's push, which replays the commit onto a different tree) `memory_remember`, `memory_forget` and the reconciler run `bash scripts/check.sh --lint-only` in the scratch worktree, on the exact commit about to be pushed (memory-mcp#24: the flag leaves out the vault's unit-test steps, which took 150 to 180 s on homelab and outran the 85 s deadline, so every commit was held; the lints and self-tests still run, a mirror commit only changes memory files and hubs, and the vault's CI uses the flag for content-only changes. Measured at 14 to 17 s on homelab, where the full check takes about 200 s; a vault whose `check.sh` predates the flag exits 2 and holds every commit). The baseline run after a hold uses the flag too. A red check is **auto-repaired once**: `scripts/generate_topic_hubs.py --apply --split` regenerates every hub and splits those over their cap, the fix is amended into the same commit (its message gains an `auto-repair:` line), and the check runs again. Only a passing commit is pushed. If the repair cannot run, changes nothing or leaves the check red, the commit is **held, never pushed**: it is kept in the vault's git dir at `refs/memory-mcp/held/<utc time>-<sha>` (`git show <ref>`; the newest 20 are kept), the writer gets an error (`memory_remember` reports `mirror_status: failed`, `memory_forget` keeps the store row), and the error carries the lint's findings (the page and line of each, from the check's `VAULT_LINT_REPORT`, up to 20 lines), the check's last 25 lines and a `baseline:` line saying whether the commit's parent passes (this commit broke the vault) or fails too (main is already red). The store holds the authoritative copy, so nothing is lost: the reconciler mirrors the row again on its next run, and a run that completes cleanly drops the held refs. The reconciler's heartbeat lists them under `held` (`ref`, `commit`, `committedAt`, `subject`) whenever any exist. A check that runs past 70 seconds (`CAIRN_CHECK_TIMEOUT_MS`, four times the slowest measured lint-only run), or past what is left of a `memory_remember`'s 85s deadline, is killed and counts as failed. A vault with no `scripts/check.sh` is pushed ungated, with a line on stderr. Auto-repair only touches hubs: a failing check that regeneration does not fix (a dangling link, a bad frontmatter) is held for a person.

After a write is published, the live vault is fast-forwarded to `origin/main`. Syncthing usually delivered other machines' pushed files first, and git refuses to fast-forward over them even when the bytes match, so the reveal first runs argus-config's `hooks/kb-absorb-lib.sh absorb <vault> origin/main` (the one shared definition, also used by kb-sync, the filing agent and homelab's kb-git-sync; argus#447). The path is `~/repos/config/hooks/kb-absorb-lib.sh` (else `~/repos/argus-config/hooks/kb-absorb-lib.sh` while the repo has its old name), overridable with `KB_ABSORB_LIB`. A missing or failing helper never fails the write: the fast-forward still runs, and if it is then blocked the `revealWarning` names the helper problem.

## Store→files reconciler

The mirror above is written synchronously **only** on stdio. Any client without a
filesystem — the CF Worker, and through it `apps/vault-agent` — writes the authoritative
row and leaves no mirror file and no commit. The reconciler is the third
write leg that closes that gap ([ADR-005](docs/decisions/adr-005-reconciler-mirrors-non-stdio-writes.md)):

```bash
pnpm run build
pnpm run reconcile      # node dist/reconcile.js
```

It reads rows written since a durable marker, materialises their mirror files and index
lines through the same machinery `memory_remember` uses, and makes **one commit per run**.
Deletions reconcile too, but only on an explicit **tombstone** — `memory_forget` soft-deletes
and leaves the row, and that `deleted_at` is the one signal that authorises removing a file.
A row merely absent from the store never does, because a store defect would then cascade into
vault-wide file loss ([ADR-006](docs/decisions/adr-006-tombstone-gated-reconciler-deletion.md)).
The file is found by its frontmatter `name` rather than a computed path, so it is still found
after being moved, and it is deleted only if its body still hashes to the row's
`content_hash`. A refusal leaves the file and the tombstone standing and is recorded in the
marker. A mirror file with an **uncommitted local edit is never overwritten** either: the
write is declined and reported, because the store's copy is durable and the edit is not.

A page whose **markdown link does not resolve** to a tracked vault file (checked root-relative
and relative to `MEMORY/`, excluding files deleted by tombstones in the same run) and matches no
page the same run writes is held out of the commit on its own, before staging. A live store row
whose page was deleted from the vault (or lives only in `ARCHIVE/`) does not count
(memory-mcp#183, memory-mcp#218). The other pages in the run are
still written and pushed. The held page is recorded in the heartbeat's `refusals` with its body
line and the link (`reason: "dangling-link"`), and retried every run until the link resolves.
A page carrying the old `[[wikilink]]` form is held the same way (`reason: "wikilink"`) until it
is rewritten as a markdown link.
If the vault's commit hook refuses a staged page (agent-memory#45), the reconciler finds that page
by running the hook on each staged memory file alone, holds it out, and commits the rest of the
batch with the marker updated. The page is recorded as `reason: "commit-refused"` (a deletion as
`"commit-refused-delete"`) with the hook's rule id when its output names one, and no matched text.
A page that links to a held page is held as a `dangling-link`, and each is retried every run. The
commit is never made with `--no-verify`.
The `memory_remember` reply names such a link at the write, so the writer finds out at once
(memory-mcp#120). A link to a hand-written
vault page the store does not hold is checked against the vault's git index, so it is accepted.
The check is skipped on a truncated store listing, and the vault's gate then checks the batch as a whole.

The reconciler exits 0 so it can never block a session from starting. The timer passes
`--strict`: a run that failed then exits 1, and `systemctl --user --failed` shows it. Failures
go to stderr and the marker means the next run picks up where it left off.

Only the `CAIRN_*` names are read (Cairn rename, phase 5: the old vault env names are ignored).

| Env var | Purpose |
|---|---|
| `MEMORY_WORKER_URL` + `MEMORY_WORKER_TOKEN` | Read through the Worker (both, or neither) |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Read Supabase directly (the default) |
| `CAIRN_VAULT_PATH` | Vault root override, default `~/cairn` |
| `KB_GIT_LOCK` | Path of the shared kb git lock, default `~/.argus/kb-git.lock` |
| `KB_ABSORB_LIB` | Path of the shared absorb helper, default `~/repos/config/hooks/kb-absorb-lib.sh`, else `~/repos/argus-config/hooks/kb-absorb-lib.sh` |
| `CAIRN_RECONCILE_STATE_FILE` | Durable marker override, default `<vault>/.claude/mcp-memory/context-reconcile-state.json` — tracked in the vault, so the files→store reindex and CI can read it |
| `CAIRN_RECONCILE_HEARTBEAT_FILE` | Last-run record override, default `~/.argus/memory-reconcile-heartbeat.json` — per-machine and untracked |

Triggers (both, per ADR-005 decision 3):

- the `SessionStart` hook, so a session begins with disk in step with the store. It is Claude
  Code config, so it lives in `argus-config` (`hooks/memory-reconcile.sh`);
- `memory-reconcile.timer`, every 20 minutes on WSL2 and the laptop, catching writes made while no Claude Code
  session is running at all. A user unit is sufficient — this needs no root.

## systemd units

This package's `systemd --user` units live in [`systemd/<env>/`](systemd/): the reconciler and
the `fetch-install` timer on WSL2 and on the native Linux laptop (`systemd/laptop/`), and
`fetch-install` only on homelab. The `memory-mcp-fetch-install` units differ on purpose: see the
comments in the homelab copy (catch-up lane) and the laptop copy (token sourced by bash, no lane).
The laptop's units are the WSL2 reconciler and timer unchanged, so the WSL2 units stay as they are.
Every `deploy` push runs `install-units` on each host (the host install jobs in `deploy.yml`), so a
promotion installs or repoints them. To do it by hand, from the deploy copy (`~/repos/agent-memory`,
detached at `origin/deploy`):

```bash
bash ~/repos/agent-memory/apps/memory-mcp/deploy.sh install-units wsl2      # or: homelab, laptop
```

It refuses from any checkout that is not exactly `origin/deploy`: install scripts only run from
`deploy`. It links each unit into `~/.config/systemd/user`, reloads the user manager, and enables every
timer. A link that still points into the argus checkout (`~/repos/argus/apps/memory-mcp/systemd/`)
is repointed here; that is the cutover from argus. A real file already at a destination is left alone.
Old-name links are left alone too. `argus-config`'s installer still
checks that each timer is actually firing — a linked but dormant timer is how argus#322 happened.

The `fetch-install` service retries a failed run (`Restart=on-failure`, 3 minutes apart, 21
starts per 2 hours, so the retries span about an hour after boot). A `--user` unit cannot order itself after `network-online.target`, so the
boot-time catch-up run can start with no network; the retry covers that
(#965). `test/node/fetchInstallUnitRetry.test.ts`
pins the directives.

On the homelab, the unit starts `fetch-install` through the catch-up lane wrapper
(`~/repos/homelab/services/catchup-lane/catchup-heavy.sh`, homelab#689). Inside the first hour
after boot the run waits its turn in the lane; later it runs the job as-is, and the daily
schedule is unchanged. If the wrapper file is absent, the unit runs `deploy.sh` directly, so a
missing file never stops the install. `TimeoutStartSec=10000` covers the lane wait (7200 s),
the I/O wait (900 s) and the job. Installed units only change after the owner reinstalls them.

Its own health is worth watching: if the timer is not running, writes accumulate in the
store and never reach disk, and nothing else surfaces that. `lastRunAt` in the heartbeat
file (`~/.argus/memory-reconcile-heartbeat.json`) is the thing to inspect; it also records
whether that run succeeded, and its error if not, and `held` lists any commits the
pre-push gate refused to push (see [Gated on the vault's check](#cairn-disk-mirror-stdio-only)). A gate-held commit with the same content as one already held reuses that ref. It is kept out of the vault on purpose —
it changes every run, and a tracked file that changes without being committed is what
stopped kb-sync merging in #429.

A run refuses to start when the vault is on a detached HEAD or has a rebase, merge,
cherry-pick or revert in progress, and writes nothing. A failed `git pull --rebase` on the
push-retry path is aborted rather than left half-done, so the vault stays on `main`.

## Deploy and release

Branch + PR: work on a branch off `origin/main`, push small commits regularly, open a draft PR on the
first push, and merge with `gh pr merge --rebase --delete-branch` once every check on the head SHA is
green (rebase and `--force-with-lease` on your own PR branch only; never a direct push to `main`). `main`
only builds and tests (`ci.yml`, job `Check (typecheck, build, smoke test, unit tests)`, the same
`pnpm check` you run once before marking the PR ready). A
push to `main` deploys and publishes nothing. CI minutes are cut in three ways
(argus-config/1591), all decided by `scripts/ci-scope.sh`
in the `Changes` job, and only when `main`'s own CI run of the commit before the push was green:

- **Docs-only skip** (homelab#483): a push that changes only `*.md` files and `docs/` skips `Check`.
- **Scoped unit tests**: a push that changes only `src/**/*.ts` and `test/{node,workers}/*.test.ts` (plus docs)
  still typechecks, builds and runs the smoke test, but runs the unit tests with
  `vitest --changed <commit before the push> --passWithNoTests`: only the tests that import a changed file.
  Any other changed path (a script, a fixture or setup file, `package.json`, the lockfile, a config, a migration,
  a workflow) runs the whole suite, because a test can read those without importing them.
- **Daily full run**: `daily-full.yml` calls `ci.yml` every day at 15:20 UTC (02:20 AEDT) and on demand, so every
  test runs at least once a day. The job `Daily full suite passed` is what the Release gate reads.

A PR, a `deploy` push, a manual run and the daily run always run `Check` in full. A hosted runner caches the pnpm
store (`setup-node`); the self-hosted runner keeps its own store. `CI` is never cancelled for a superseded push to
`main`: each `main` SHA needs its own run for the Release gate. Production changes when the owner approves the
promotion card on the ops hub, which fast-forwards `deploy` to a commit already on `main`
(argus-config#1048). That one push runs one workflow:

- **`deploy.yml`**, four jobs, all only on `deploy`:
  - `Deploy CF Worker`: renders `wrangler.deploy.jsonc` (`scripts/render-wrangler.ts`), applies the D1
    migrations with the D1 token, then `wrangler deploy` with the deploy token (`memory.example.com`). Each
    Cloudflare value is read from Secrets Manager by key name for the one step that needs it
    (`scripts/bws-env.sh`), and a missing, empty or duplicated key stops the job before it touches Cloudflare.
  - `Publish stdio release`: `deploy.sh build-publish` builds the stdio runtime and publishes the
    `memory-mcp-<short sha>` Release at the promoted commit (a redeploy of the same commit is a
    no-op).
  - `Install host units (homelab)` and `Install host units (wsl2)`: after `Publish stdio release`, each
    takes a host lock, moves the deploy copy (`~/repos/agent-memory`) to `origin/deploy`, runs
    `deploy.sh install-units <env>`, then `deploy.sh fetch-install`, and reads back that both new
    units are loaded and `memory-mcp-fetch-install.timer` is active. Each runs on its environment's
    self-hosted deploy runner (`[self-hosted, homelab, deploy]`, or the WSL2 host's runner: `[self-hosted, wsl2-deploy]`, or `[self-hosted, laptop-deploy]` when `DEPLOY_HOST=laptop`). With `DEPLOY_HOST=laptop` that job runs `install-units laptop`, not `wsl2`, so the laptop gets its own units. A
    re-run on the same SHA is a no-op.
  - The Worker and `Publish stdio release` jobs set `NODE_OPTIONS=--max-old-space-size=1536` at job
    level so the build and wrangler's bundling stay within the runner's heap cap
    (memory-mcp#13).
- No `Release` workflow runs: it was removed (config/1979) once the deploy rules retired the release step (argus-config/1504), with `.releaserc.json`, `scripts/release-needed.sh` and the vendored `scripts/ci/release-*.sh` scripts. A promotion cuts no version and no tag; what is live is the `deploy` head SHA, shown on the hub's promotion card. The `memory-mcp-<short sha>` stdio Releases above are unaffected: they come from `deploy.sh build-publish`, not from the removed workflow.

The wiring is pinned by `test/node/deployBranch.test.ts`, `deployBuildPublish.test.ts`,
`deployInstallUnits.test.ts` and `ciScope.test.ts` (the scope script, `ci.yml` and `daily-full.yml`).

**Repository settings and host files** (a `deanjstone/agent-memory` repo variable; values live in
Bitwarden, never in a file):

| Name | Kind | Value |
|---|---|---|
| `CI_RUNS_ON` | variable | unset (the long CI and daily jobs read it; the README guard and Scrub always run on `ubuntu-latest`; the deploy jobs ignore it) |
| `~/.bws_token` | host file, on the deploy runner's user, mode `600` | `BWS_ACCESS_TOKEN=...` (with or without `export `), the read-only `actions-read` token for the `actions` project |

No workflow is handed a Secrets Manager token. The deploy host reads `~/.bws_token` itself
(`scripts/bws-env.sh` and `scripts/render-wrangler.ts`), so `deploy.yml` names no `BWS_ACCESS_TOKEN` and the
only secret a workflow reads is `GITHUB_TOKEN` (`test/node/directDeploy.test.ts` and
`test/node/deployBranch.test.ts` fail a change that adds one). The pattern and its worked example are in
[docs/direct-deploy.md](docs/direct-deploy.md). The repository secret `BWS_ACCESS_TOKEN` is no longer read; see
that doc's owner steps before deleting it. See [Secrets](#secrets) for the keys.

The Worker and release jobs run on a self-hosted deploy runner (`[self-hosted, homelab, deploy]`). The install jobs run on the host deploy runner for their environment (`[self-hosted, homelab, deploy]` and the WSL2 host's runner). The WSL2 runner is chosen by the repo variable `DEPLOY_HOST`: unset or `wsl2` gives `[self-hosted, wsl2-deploy]`, `laptop` gives `[self-hosted, laptop-deploy]`. Setting the variable and registering the laptop runner are owner steps. They never read `CI_RUNS_ON`; the CI check runs on GitHub-hosted by default.

**Roll back** with a revert on `main` plus a promotion, or the hub rollback card at an earlier `deploy`
SHA. Never force-push `deploy`. The full rollback path is in [docs/direct-deploy.md](docs/direct-deploy.md#rollback).

**Break-glass** (a dead hub or runner only, at the owner's live approval of the exact command, from a
checkout at `origin/deploy`): `pnpm run deploy` (`wrangler deploy`, which checks the checkout first),
and on a machine `bash ~/repos/agent-memory/apps/memory-mcp/deploy.sh fetch-install --force`.

## Secrets

Every private value lives in Bitwarden Secrets Manager (BWS), never in the tree: the secrets standard of
argus-config/1414, applied here by
memory-mcp/16 (memory-mcp#16). The keys are `MEMORY_MCP_<KEY>`:

| BWS key | Project | Read by | What it is |
|---|---|---|---|
| `MEMORY_MCP_D1_DATABASE_ID` | `actions` | `deploy.yml`, through `scripts/render-wrangler.ts` | the D1 database id, rendered into `wrangler.deploy.jsonc` |
| `MEMORY_MCP_CF_ACCOUNT_ID` | `actions` | `deploy.yml`, through `scripts/bws-env.sh` | the Cloudflare account id |
| `MEMORY_MCP_CF_API_TOKEN` | `actions` | `deploy.yml` | the deploy token (Workers Scripts: Edit) |
| `MEMORY_MCP_CF_D1_TOKEN` | `actions` | `deploy.yml` | D1 edit across the account, for the migrations only |
| `MEMORY_MCP_SUPABASE_URL` | `personal-machine-secrets` | `deploy.sh fetch-install` | the stdio runtime's `SUPABASE_URL` |
| `MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY` | `personal-machine-secrets` | `deploy.sh fetch-install` | the stdio runtime's `SUPABASE_SERVICE_ROLE_KEY` |
| `MEMORY_MCP_WORKER_TOKEN` | `personal-machine-secrets` | `deploy.sh fetch-install` | optional: the Worker cutover bearer token |

- **`scripts/bws-env.sh`** runs one command with BWS keys exported under the names it needs
  (`bash scripts/bws-env.sh MEMORY_MCP_CF_D1_TOKEN=CLOUDFLARE_API_TOKEN -- <command>`). The token comes from
  `BWS_ACCESS_TOKEN` or `~/.bws_token`, never an argument; it fails closed on a key that is missing, empty or
  present twice; it registers each value with `::add-mask::` under Actions and never prints one.
- **`scripts/render-wrangler.ts`** fills the `@@MEMORY_MCP_<KEY>@@` placeholders of `wrangler.jsonc` into the
  gitignored `wrangler.deploy.jsonc` (mode 600), from the environment or, for a missing value, `bws secret list`. The
  Worker route and zone come from the config repo's `scripts/links.sh` registry (or `MEMORY_MCP_WORKER_ROUTE` /
  `MEMORY_MCP_ZONE_NAME` in the environment); `deploy.sh fetch-install` resolves `MEMORY_WORKER_URL` the same way.
- **The scan gate**: [`.gitleaks.toml`](.gitleaks.toml) (gitleaks' defaults plus the personal-data rules, each
  allowlist saying why) runs over the tree in the `scrub` job of the root
  [CI workflow](../../.github/workflows/ci.yml) (GitHub-hosted `ubuntu-latest`). By hand:
  `gitleaks dir . --config .gitleaks.toml --redact=100 --no-banner`.

## Memory key conventions

Use path-like keys for organisation:

```
project/example-app/status
project/example-tool/materials
conventions/git-branches
conventions/commit-format
context/active-work
context/stack
personal/tools-evaluating
```

Primary tag controls snapshot grouping. Tags map to `## sections`:
- `["project", "example"]` → `## project`
- `["convention"]` → `## convention`
- `["context"]` → `## context`
