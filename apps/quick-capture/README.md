# quick-capture

Phone-first PWA that records a capture in a vault. `server/` is an Express API that
also serves the `web/` build (React 19, Vite, Tailwind). It runs on homelab, port 3850, over
Tailscale.

- `vault: context` → a **memory**, written through memory-mcp's remote endpoint
  (the links registry's `memory` entry, bearer `MEMORY_MCP_TOKEN`) by calling `memory_remember`. quick-capture
  writes no file and runs no git in the CONTEXT vault: the memory reconciler
  (`memory-reconcile.timer`, every 20 minutes) mirrors the stored row into the vault as
  `MEMORY/<type>_<slug>.md`. See [Context captures](#context-captures).
- `vault: cortex` → a note in `~/CORTEX/00_INBOX/` (`CAPTURE_INBOX_DIR`), with the frontmatter
  below. The CORTEX `sorter` agent routes by reading the content and ignores capture frontmatter.

A daily sequence number per local date comes from the shared myargus Supabase project
(`next_quick_capture_sequence`). Each capture also inserts a telemetry row into
`quick_capture_events`. A failed telemetry insert is logged and does not fail the capture.

## Settings

The PWA header includes a Settings button with a **Font** option:

- **IBM Plex Sans** (default, unchanged — sets no `data-font` attribute).
- **Aspekta + Azeret Mono** (sets `data-font="aspekta"`, using the `font-aspekta` registry item's font files under `web/public/fonts/ds/`).

The choice persists across reloads via the `ds-font` cookie (shared across `COOKIE_DOMAIN` with a `localStorage` fallback) and is applied before first paint by an inline init script in `web/index.html`.

## Layout

| Path | What |
|---|---|
| `server/` | Express + Supabase API (`src/`), vitest tests (`test/`) |
| `web/` | React PWA (Vite, Tailwind, `public/sw.js` service worker) |
| `deploy.sh` | Builds both halves and syncs them to `~/.argus/quick-capture` (break-glass, see Deploy) |
| `links.json` | The myargus links registry, vendored from `deanjstone/frontend`; `server/src/lib/links*.ts` and `web/src/lib/links*.ts` are its URL builders (see Links registry) |
| `scripts/` | `check.sh` (the local gate; it takes the host-wide heavy lock, argus-config/1506 (argus-config#1506)), `heavy-lock.sh` and `heavy-lock.lock` (vendored from argus-config byte-for-byte; its `scripts/sync-heavy-lock.sh` rewrites both, never edit them here: `check.sh` re-runs itself through the script so one full check runs at a time per host, waits while memory `some avg60` is 10 or more, prints `waiting for the host lock` while queued, and exits 75 once `HEAVY_LOCK_TIMEOUT` (3600 s) passes), `promote.sh`, `require-deploy-checkout.sh`, `scrub-scan.sh` (the private-value scan, rules in `.gitleaks.toml`), `link-check.sh` and `link-check-config.mjs` (the host-literal ban), `vendor-links.sh` (re-vendors the link check), `ci-docs-only.sh` (what a push to `main` may skip or scope), `ci/` (`install-gitleaks.sh`, `check-host-pnpm.sh`; release helpers vendored from argus-config and synced, never edited here: `release-gate.sh`, `release-proof.sh`, `release-with-retry.sh`, `release-scripts-check.sh`, `release-scripts.lock`) |
| `.github/workflows/` | `test.yml`, `deploy.yml`, `readme-guard.yml`, `link-check.yml` |
| `docs/diagrams/` | Architecture, capture flow, and build and deploy diagrams (self-contained HTML, indexed in its README) |
| `docs/deploy-branch.md` | How production changes: promotion, replay, rollback, break-glass |
| `test-*.bats` | Shell tests for the deploy lock (`test-deploy-lock.bats`), the deploy host-config guard (`test-deploy-host-config.bats`), and the heavy lock wiring (`test-heavy-lock.bats` fails on a vendored copy that no longer matches its lock) |

## Prerequisites

- Node 22 and pnpm. The pnpm version is pinned by `packageManager` in the root `package.json`
  only: a pin in `server/package.json` would be rsynced to homelab and make its lockfile carry
  pnpm itself.
- `bats` on PATH (`apt install bats`) and `jq` for the full gate.
- A Supabase project with the sequence function and tables above, to run the server.

## Configuration

Environment variables the server reads (names only; `.env.example` is the template, and
the real `.env` lives on homelab, never in git; `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
are held in Bitwarden Secrets Manager under those exact key names, so read them by name with
`bws secret list`, never from a committed file):

| Variable | Default | Purpose |
|---|---|---|
| `SUPABASE_URL` | none, required | The shared myargus Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | none, required | Service-role key (never the anon key); the server refuses to start without both |
| `PORT` | `3850` | Listen port |
| `CAPTURE_INBOX_DIR` | `$HOME/CORTEX/00_INBOX` | Where `vault: cortex` notes are written |
| `MEMORY_MCP_TOKEN` | none | Bearer token for memory-mcp's `/mcp`: its write-only token (BWS key `memory-mcp-write-token`, memory-mcp#9), which may call `memory_remember` and nothing else. Never the full-power `MCP_AUTH_TOKEN`. Without it the server still starts and `vault: cortex` works, but a `vault: context` capture answers `503`. Read it from Bitwarden Secrets Manager by key name, never from a committed file |
| `MEMORY_MCP_ORIGIN` | none | Replaces the origin (`scheme://host[:port]`, no path) of memory-mcp's remote MCP endpoint, for a local or preview run. The endpoint itself is the `memory` entry of the links registry; a value with a path, or one that is not a URL, stops the server at start. Replaces the old `MEMORY_MCP_URL`, which took a full URL and is no longer read |
| `WEB_DIST_DIR` | `web/dist` beside the server build | The built PWA the server serves |
| `CURATED_REPOS` | `none` | Comma-separated curated repo names for the repo picker (`GET /api/repos`). `"none"` is always prepended; invalid repo names stop the server at start. Required by `deploy.sh` (at least one repo besides `"none"`) unless `QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0` |
| `LINKS_JSON` | vendored placeholder `links.json` | Path to the deployment's `links.json` registry on the host. Sets the live `memory` MCP endpoint (still overridable by `MEMORY_MCP_ORIGIN`), the shared `cookieDomain`, and the app-switcher entries injected into `index.html` at serve time (without exposing `tailnetHost`). Required by `deploy.sh` (non-placeholder values) unless `QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0` |
| `ICONS_DIR` | `web/dist/icons` (generic default icons) | Optional directory on the host containing `apple-touch-icon.png`, `icon-192.png`, and `icon-512.png`, mounted at `/icons` ahead of `WEB_DIST_DIR`. Validated at startup and by `deploy.sh` when set |
| `QUICK_CAPTURE_REQUIRE_HOST_CONFIG` | `1` (deploy-time only) | Read by `deploy.sh`: requires `${DEST}/.env` to hold valid non-placeholder `CURATED_REPOS`, `LINKS_JSON`, and valid icons (`scripts/check-host-config.mjs`) before building or syncing. Set to `0` to allow a placeholder deploy |
| `WHIM_RECEIVER_ENABLED` | off | Set to `1` to mount the Whim voice-note receiver at `POST /api/whim` (Tailscale only). Off by default; nothing sets it in this repo |
| `WHIM_BEARER_TOKEN` | none | Required with the receiver: the bearer token Whim sends. Read from Bitwarden Secrets Manager, never committed |
| `WHIM_HMAC_SECRET` | none | Required with the receiver: the HMAC secret that signs each Whim request. Same source as above |
| `WHIM_INBOX_DIR` | none | Required with the receiver: directory holding one folder per accepted note (`audio.m4a`, `metadata.json`). Keep it on persistent disk |
| `WHIM_WHISPER_BIN` | none | Required with the receiver: path to the `whisper-cli` binary (whisper.cpp). Built on homelab from a checkout, not committed |
| `WHIM_WHISPER_MODEL` | none | Required with the receiver: path to the ggml model. The choice is `ggml-base.en.bin` (see quick-capture#83) |
| `WHIM_FFMPEG_BIN` | `ffmpeg` | Path to the `ffmpeg` binary. Each note's `audio.m4a` is converted to a temporary 16 kHz mono wav before whisper-cli runs, because whisper-cli does not read m4a. Install ffmpeg on the host (`apt install ffmpeg`, or a static build into `~/.local/bin`) |
| `WHIM_WHISPER_THREADS` | `4` | Threads per transcription |
| `WHIM_WHISPER_MEMORY_MAX` | `1G` | Memory cap on each transcriber run (systemd transient scope, no swap) |
| `WHIM_WHISPER_CPU_QUOTA` | `200%` | CPU share cap on each transcriber run |

The receiver follows the Whim webhook contract v1. It verifies the bearer token, the five-minute clock skew, the HMAC signature and the part hashes, then stores each note once, keyed by Note ID. A `configuration.test` is acknowledged and not stored. Accepted notes are transcribed by a worker that runs every 30 seconds, and once at startup, so notes accepted before a restart are picked up. It transcribes one note at a time with `whisper-cli` (base.en, 4 threads) into a `whim-<note id>.md` inbox note, keeps the audio and retries up to three attempts, then leaves a visible failure note. Each run is capped at 1 GB of memory with no swap and 200% CPU. Audio is deleted 14 days after a note finishes. Model choice and the benchmark are recorded on quick-capture#83.

## Links registry

Every myargus or tailnet URL in code comes from the governed links registry in
[`deanjstone/frontend`](https://github.com/deanjstone/frontend) (its ADR-0004), pinned by
`web/components.json` at frontend `v3.45.2`, with the links data at registry revision 6:

- `links.json` is the placeholder data in the public tree. `server/src/lib/links.ts` and `web/src/lib/links.ts` are the generated
  builders (`appUrl`, `mcpUrl`, `COOKIE_DOMAIN` and the rest); the server copy imports
  `./links-core.js` because tsc output cannot resolve the web `@/` alias.
  At runtime, setting `LINKS_JSON` in the host's `.env` loads the host's real registry in `server/src/host-config.ts`,
  resolving `memory-mcp` and injecting `cookieDomain` plus live switcher apps into `index.html` (`web/src/lib/runtime-links.ts`)
  while keeping the tracked files on placeholders.
- Code never writes a host: the server builds memory-mcp's endpoint with `mcpUrl("memory")` and the
  PWA shares its theme (`ds-theme`) and font (`ds-font`) cookies on `COOKIE_DOMAIN`. An environment variable may override an origin
  only (`MEMORY_MCP_ORIGIN`), never a whole URL.
- `bash scripts/link-check.sh` bans host literals in code, flags retired hosts, and compares the
  vendored `links.json` revision with frontend's public copy (content is compared only when
  `LINKS_UPSTREAM` names another source). It blocks: `scripts/check.sh` step 6 and the `Link check`
  workflow both fail on any finding. Markdown, tests and the vendored files are exempt.
- To pick up a link-check change, run `bash scripts/vendor-links.sh vX.Y.Z` and commit the result;
  it never overwrites `links.json` or the builders. Never edit a vendored file. They are exempt from
  oxlint, and the scrub scan accepts the tailnet hostname in these three files only (frontend#242
  decides whether it stays public).

## Run locally

```bash
pnpm install && pnpm --dir server install && pnpm --dir web install
pnpm --dir web build                  # the server serves web/dist
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... pnpm --dir server dev
```

`pnpm --dir web dev` starts Vite and proxies `/api` to `localhost:3850`, so run it beside the
server for live reload of the UI.

## API

- `POST /api/capture`: write a note (schema below).
- `GET /api/repos`: `{"repos": [...]}`, the curated repo list the form offers
  (`server/src/routes/repos.ts`).

### Capture schema

`POST /api/capture` with a JSON body:

| Field | Required | Values |
|---|---|---|
| `title` | yes | Up to 200 characters. Newlines and runs of whitespace collapse to one space. |
| `body` | yes | Free text, written verbatim as the note body. |
| `capture_type` | yes | `idea`, `task`, `bug`, `memory` |
| `candidate_type` | memory only | The CONTEXT v2 memory type: `fact`, `preference`, `pattern`, `decision`, `tension`, `question`, `methodology`, `reference`. Required when `capture_type` is `memory`, rejected otherwise. |
| `vault` | no | `cortex` (default when omitted), `context`, or `cairn`. `cairn` is the new name for `context` (context/433) and is stored as `context`, so both values write the same memory. Memory captures must use `context` or `cairn`. A `context` or `cairn` body is at most 9500 characters (one memory is capped at 10000). |
| `repo` | no | A bare repo name (`[A-Za-z0-9._-]`, up to 100 characters). `none`, `general` and empty mean not repo-specific. |

An invalid body gets `400 {"error": "..."}` and nothing is written. The rules live in
`server/src/validate.ts`. A success is `201 {"filename": "..."}` for `cortex` and
`201 {"key": "..."}` for `context` (the memory key, below). `context` also answers `502` when
memory-mcp refuses or is unreachable (nothing is recorded, so the PWA shows the error and the
owner retries) and `503` when `MEMORY_MCP_TOKEN` is not set.

### Context captures

The contract for `vault: context` (quick-capture#17,
decided in context#427). The server posts one
JSON-RPC `tools/call` of `memory_remember` to memory-mcp's `/mcp` endpoint, with no handshake first,
which is all the write-only token allows (`server/src/memory-mcp.ts`):

| memory field | Value |
|---|---|
| `type` | `candidate_type` for a memory capture; `question` for an `idea`, `task` or `bug` (no memory type fits them, and `question` keeps them visible in the vault for triage) |
| `key` | `<type>_<title slug>_<yyyymmdd>_<seq>`, e.g. `preference_prefer_pnpm_20261117_003`. The daily sequence makes it unique, so a repeated title never overwrites a memory (an update would need a `reason`) |
| `content` | the body verbatim, then `---` and a line `Captured by quick-capture (<capture_type>) on <date>[ for <repo>].` |
| `description` | the title, cut to 150 characters (the mirror page's one-line summary) |
| `tags` | `quick-capture`, `capture-<capture_type>`, and `repo-<repo>` when a repo is set. No `source:` tag: memory-mcp stamps `source:remote-mcp` itself |
| `topic` | not sent, so the page is filed under `unsorted` for the owner to move |

The Worker has no vault access, so the page appears in `~/CONTEXT/MEMORY/` when the reconciler next
runs, up to about 20 minutes later. The memory store holds the row at once. The sequence counter
and the telemetry row work as for cortex; the telemetry `filename` column holds the memory key.

A `vault: context` capture no longer carries the capture frontmatter below, and
`inbox-process` no longer sees it: that frontmatter, `status` and the issue routing apply to
`vault: cortex` notes only. An `idea`, `task` or `bug` sent to `context` is now a memory page, not a
GitHub issue.

### Cortex note format

The cortex note is written to `{date}_capture-{seq:03d}_{capture_type}_{repo|general}_{slug}.md` (underscores separate the fields, hyphens appear only inside them; context#276):

```yaml
---
type: Capture
title: "<title>"                # JSON-escaped, so quotes in a title are safe
capture_type: idea | task | bug | memory
candidate_type: <memory type>   # memory captures only
source: quick-capture
vault: cortex | context
repo: <repo>                    # omitted when not repo-specific
created: 2026-10-08T09:30:00+10:00
status: new
---

<body>
```

Cortex notes are read by the CORTEX `sorter`, which routes on the content. The fields still mean:
`capture_type` (the kind), `repo` (the target repo, `deanjstone/<repo>`), `source`
(`quick-capture`: typed by a person) and `status` (`new` until triaged).

### Compatibility

Older clients keep working unchanged: an `idea`/`task`/`bug` payload with or without `vault`
and `repo` is accepted as before (a `context` one is now stored as a memory, see above). Two inputs that used to be accepted are now rejected: an
unknown `vault` (previously silently written to cortex) and a `capture_type` or `repo` that
is not in the table above (previously written into the filename and YAML unchecked).
Captures already in the inbox are untouched. The only change to new files is the added
`source: quick-capture` line (and `candidate_type` on memory captures).

## Develop and test

Branch + PR: work on a branch off `origin/main` in your own worktree, push small commits regularly,
open a draft PR on the first push, and run `pnpm run check` once before marking it ready. Rebase onto
`origin/main` when it moves and push with `--force-with-lease` (own PR branch only). Merge with
`gh pr merge --rebase --delete-branch` once every check on the head SHA is green; never push to `main`
directly. `pnpm run check` is the one local gate (`scripts/check.sh`). It installs all three lockfiles, then runs oxlint (type-aware),
the server typecheck, tests and build, the web tests and build, the five bats suites and the
scrub scan (`scripts/scrub-scan.sh`, skipped with a note when gitleaks is not on PATH; CI installs
a pinned one). On success it prints `check: pass <sha>`.
The script resolves the repo root from its own path, so `bash /path/to/quick-capture/scripts/check.sh`
checks this tree from any directory (another repo's pre-push gate calls it that way).

```bash
pnpm run check
# or one half at a time:
pnpm --dir server test        # vitest; set TZ=Australia/Brisbane
pnpm --dir server typecheck
pnpm --dir web test
pnpm --dir web build          # runs tsc --noEmit first, so it is also the web typecheck
bats test-deploy-lock.bats test-heavy-lock.bats
bash scripts/scrub-scan.sh    # gitleaks + personal-data rules; prints rule and file, never a value
```

The server tests assert local timestamps at `+10:00`, so they need `TZ=Australia/Brisbane`
(`check.sh` and CI set it). `.github/workflows/test.yml` runs `pnpm run check` on every push to
`main` and on pull requests, with two cheaper paths for a push to `main`
(quick-capture#25, the
argus-config/1586 pattern). Both need main's own `Test` runs of the commit before the push to be green
(`scripts/ci-docs-only.sh`, the `Changes` job); anything else runs the whole check.

- **Docs-only**: a push that changes only `*.md` files and `docs/` runs only the scrub scan (homelab#483).
- **Scoped**: a push that changes only `server/{src,test}/**/*.ts` and `web/{src,test}/**/*.ts(x)` (plus
  markdown and `docs/`) installs, lints and typechecks the whole tree, then runs only the tests
  `vitest related` reaches from the changed files, plus the two tests that read files by path
  (`server/test/links-vendored.test.ts`, `web/test/v3-adoption.test.ts`). No builds, no bats
  (`CHECK_SCOPE_BEFORE` in `scripts/check.sh`, which runs the whole check on a deleted file or any
  file it cannot prove covered).

A PR, a manual run and the daily run run the whole check. `.github/workflows/daily-full.yml` calls
`test.yml` once a day (16:30 UTC, 03:30 AEDT) and ends in `Daily full suite passed`; Release reads it
(below). A red or stale daily run blocks promotion: fix the cause, then rerun or dispatch `Daily full`.

### Safe to publish

The tree holds no private value (the scrub scan fails on a tailnet or LAN address, a `ts.net` host,
an email or an id). The workflows other than `deploy.yml` run on `vars.CI_RUNS_ON` (default
`ubuntu-latest`), read no secret but `GITHUB_TOKEN` and never use `pull_request_target`
(`test-public-safe.bats`). `deploy.yml` is the one self-hosted job and starts only on a push to
`deploy` or a dispatch.

### Keeping this README current

`.github/workflows/readme-guard.yml` fails a push that changes a workflow, a deploy, install or
promote script, `package.json` scripts, an env template or a CLI entry point without touching a
README. A change says why it needs none with a commit-message line
`README: not needed because <reason>`, or the same line in the pull request body
(`.github/pull_request_template.md` has the line).

## Deploy

Production changes only from the `deploy` branch, never from a merge to `main`. Full runbook:
[`docs/deploy-branch.md`](docs/deploy-branch.md).

1. A change lands on `main` and `test.yml` runs the gate. Nothing deploys.
2. The owner approves the quick-capture promotion card on the ops hub. That fast-forwards
   `deploy` to a commit already on `main`. Break-glass when the hub is dead:
   `scripts/promote.sh --dry-run <sha>` to preview, then `scripts/promote.sh <sha>` (owner's live
   approval of the exact command; fast-forward only).
3. The push to `deploy` runs `deploy.yml` on the homelab runner (`runs-on: [self-hosted, homelab, deploy]`,
   a literal, not a variable), then `bash deploy.sh` with `HOMELAB_HOST=local`. `deploy.sh` first verifies
   the target host's `~/.argus/quick-capture/.env` (`CURATED_REPOS`, `LINKS_JSON`, and icons via
   `scripts/check-host-config.mjs`) before building or syncing, then builds both halves, rsyncs them to
   `~/.argus/quick-capture/` and restarts the `quick-capture` user unit.

Roll back with `git revert` on `main` plus a new promotion, never a force-push of `deploy`. The
ops hub's Roll back card is the other path: it dispatches `deploy.yml` at a release tag (`vX.Y.Z`)
and redeploys that version without moving `deploy`. The guard accepts the tag only if `deploy`
already held its commit, and only a release cut after this change can be rolled back to.

`deploy.sh` run by hand is break-glass (a dead hub or runner), from a checkout of `origin/deploy`
with the owner's live approval. `scripts/require-deploy-checkout.sh`, its first step, refuses
unless the checkout is exactly `origin/deploy` with no modified tracked files. It also takes one
per-host deploy lock, `~/.cache/argus-deploy.lock`, shared with every repo's guard, so two
deploys on a host never overlap: it waits `ARGUS_DEPLOY_LOCK_WAIT` seconds (3600), then refuses
naming the holder; `ARGUS_DEPLOY_LOCK=off` skips it. Off homelab, `deploy.sh` deploys over ssh to
the host named by `HOMELAB_HOST` (default `homelab`); `HOMELAB_HOST=local` forces the local path.

This repo holds the source only. The systemd unit (`quick-capture.service`), the first-time
`install.sh` and a `.env.example` live in
`deanjstone/homelab` at `services/quick-capture/`;
`.env.example` is kept here too, for local development.
