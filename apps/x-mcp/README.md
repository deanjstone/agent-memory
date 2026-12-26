# x-mcp

A read-only X/Twitter MCP server (it never writes to X). It exists for one tool,
`scrape_bookmarks`, which reads the bookmarks of the dedicated agent X account so
`inbox-process` has material to synthesise wiki pages from. One further tool,
`save_post`, writes a post an agent chose into the local cairn vault.

It is a vendored, heavily modified snapshot of
[`Barresider/x-mcp`](https://github.com/Barresider/x-mcp) (MIT). Upstream could
*set* a bookmark but never read the list back; the whole write surface was
dropped and the read side added. See `AGENTS.md` for the reasoning and `NOTICE`
for the statement of changes.

## Diagrams

Architecture, bookmark to reference memory, and build and deploy, as static HTML/SVG: [`docs/diagrams/`](docs/diagrams/README.md).

## Tools

| Tool | What it does |
|---|---|
| `scrape_bookmarks` | The signed-in account's own bookmarks, newest first. **Full post text** (a post the list cut short is read again from its permalink), plus author, timestamp, media, metrics, and `links`: every off-X address the post carries, card or inline, with t.co expanded to its final URL. A quote post also carries `quotedPost` (its text, URL, author and links). |
| `scrape_posts` | Posts on whatever page the browser is currently on |
| `scrape_profile` | A user's profile and recent posts |
| `scrape_comments` | Comments and replies on a given post, **every comment scraped** up to `maxComments` (not a top-N cut), each with `postId`, `url`, `createdAt`, author, content and metrics. `totalComments` is the number returned. |
| `scrape_timeline` | The For You or Following timeline |
| `scrape_trending` | Current trending topics |
| `search_twitter` | Search posts |
| `search_viral` | Search posts above an engagement floor |
| `save_post` | Save one post (by URL) into the cairn vault as an X source note — see below. The only tool that writes, and it writes the vault, never X. |

There are no tools that post, reply, like, retweet, or bookmark. That is
deliberate and test-enforced — see `AGENTS.md`.

Only `scrape_bookmarks` returns untruncated text; the others abbreviate post
previews to 100 characters, since they are for discovery rather than ingest.

## Where it runs: the deploy host only

x-mcp runs on one deploy host and nowhere else. The X session, the Chromium it drives
and the daily ingest all live there, and a second copy elsewhere would be a second copy
of the session. `deploy.sh` refuses on any other host (`require-deploy-host.sh`, which
checks the short hostname against `X_MCP_DEPLOY_HOST`; unset means refuse). Other
machines install nothing; they launch the deploy host's server over `ssh` (next section).

## Running it

On the deploy host, from a checkout at `origin/deploy`:

```bash
pnpm install          # from the repo root
pnpm run build        # tsc → dist/
X_MCP_DEPLOY_HOST=<deploy-host> ./deploy.sh   # install runtime to ~/.argus/x-mcp/
```

`deploy.sh` needs no secrets and writes no credential to disk.

The runtime's packages are installed from this app's `pnpm-lock.yaml` and `pnpm-workspace.yaml`
(their overrides) with `--frozen-lockfile`, through `scripts/install-runtime.sh`. The deploy then
fails if the installed `hono` or `cross-spawn` is not the version the lockfile pins
(`scripts/check-runtime-pins.mjs`), so a security pin always reaches the runtime or stops the deploy.

In normal use nobody runs that by hand: a push to `main` deploys nothing, and the owner's
Approve on the ops-hub promotion card fast-forwards `deploy` to a `main` commit. That push
runs `deploy.sh` on the deploy runner (`.github/workflows/deploy.yml`) and cuts no version: the
`Release` workflow was removed (config/1979 (config#1979))
once the deploy rules retired the release step
(argus-config/1504 (argus-config#1504)), with
`.releaserc.json`, `scripts/release-needed.sh` and the vendored `scripts/ci/release-*.sh` scripts.
What is live is the `deploy` head SHA, shown on the ops-hub promotion card, and the versions
already tagged stay as they are. `deploy.sh` refuses unless the checkout is exactly
`origin/deploy`.

The `deploy` push runs no test suite, and now no workflow at all. The release gate that used to read the `CI`
run on the promoted SHA and the latest `daily-full.yml` run
(argus-config/1595 (argus-config#1595)) went with `release.yml`; nothing
blocks a promotion on a red SHA or a stale daily run any more, so fix a red `main` rather than promoting over it.

The CLI reads `AUTH_DIR` from a `.env` in its working directory, so run it from the
runtime directory: `cd ~/.argus/x-mcp && node dist/cli.js check`. Every `node
~/.argus/x-mcp/dist/cli.js …` below means that, on the deploy host.

## Using it from another machine

The transport is **stdio over `ssh <deploy-host>`**: no new listener, no port, nothing on the
tailnet or the internet beyond the SSH the machines already use. The server speaks
JSON-RPC on stdout, and `ssh -T` passes that through byte for byte (checked: a request
line piped through `ssh -T -o BatchMode=yes <deploy-host>` came back identical, and a no-op
command printed 0 bytes of banner or motd). HTTP over the tailnet was the alternative; it
would need a listener, a bearer token and a unit for a server with one tool and one
caller at a time, so it is not worth it.

When the client goes away (stdin ends, or the process gets SIGHUP), the server closes its headless
browser and exits, so no `dist/mcp.js` or Chromium is left behind on the host (x-mcp#29).

Register it in each environment as a user-scope stdio server named `x`. The `~` is
expanded by the deploy host's shell, not the local one:

```json
{
  "x": {
    "type": "stdio",
    "command": "ssh",
    "args": [
      "-T",
      "-o", "BatchMode=yes",
      "-o", "ServerAliveInterval=30",
      "<deploy-host>",
      "bash ~/.argus/hooks/x-mcp-launch.sh"
    ]
  }
}
```

Equivalent: `claude mcp add --scope user x -- ssh -T -o BatchMode=yes -o ServerAliveInterval=30
<deploy-host> 'bash ~/.argus/hooks/x-mcp-launch.sh'`. On the deploy host itself the entry is
the plain `{"type": "stdio", "command": "bash", "args": ["/home/<user>/.argus/hooks/x-mcp-launch.sh"]}`.

`deploy.sh` copies `x-mcp-launch.sh` into `~/.argus/hooks` from the config repo's `hooks/`: a sibling checkout named `config`, then one named `argus-config`, then `~/repos/config`, then `~/repos/argus-config` (the repo is being renamed, so both names work).

- Add a `Host <deploy-host>` entry to `~/.ssh/config` whose `User` is the account that
owns the session on the deploy host.

### Installing a session

The session file lives on the deploy host at `~/.argus/x-mcp/auth/twitter.json` (mode 600).

There is no automated login. Sign in to **your own X account** yourself, then import that
browser session. Browser-cookie sign-in is for the reader's own account only: do not import
cookies from, or use this server to read, an account you do not own.
`node ~/.argus/x-mcp/dist/cli.js import-cookies --help` lists the ways to import it, and
`node ~/.argus/x-mcp/dist/cli.js check` confirms it took.

Cookies for domains other than x.com/twitter.com are dropped on import, so a
whole-jar export is safe to hand over. The session lands in
`~/.argus/x-mcp/auth/twitter.json` (chmod 600).

When a tool starts failing with `SessionError` or `BookmarksAuthError`, the
session has expired — re-import with `import-cookies`. (There is no `login`
command.)

X moved Bookmarks under History: `/i/bookmarks` now redirects to `/i/history`,
which opens on a **Bookmarks** tab beside a **Likes** tab. The scraper accepts
that landing, selects the Bookmarks tab if Likes is showing, and only treats a
redirect into the login or onboarding flow as an expired session. A
`BookmarksLandingError` means the page landed somewhere else entirely — the
session may be fine and X has probably moved the page again.

Restart Claude Code after registering the `x` MCP server.

## Ingest into the cairn vault

Run on the deploy host. The MCP tool reads bookmarks live in a session. `ingest` turns them into vault source
files, replacing the old `x_bookmarks_ingest.mjs` script and the
`twitter-web-exporter` step it was built around:

```bash
# See what it would write (reads X, fetches no images, publishes nothing):
node ~/.argus/x-mcp/dist/cli.js ingest --vault ~/cairn --max 20 --dry-run --show

# Write it:
node ~/.argus/x-mcp/dist/cli.js ingest --vault ~/cairn
```

Per new bookmark it writes `00.INBOX/x_<handle>_<post_id>.md` in the defined X source
shape (`type: source`, `source`, `author`, `published`, `tags: [clippings, twitter]`,
plus `post_id`, `handle`, `platform: x`, `metrics` and `links`, with `published` in Sydney time); the nightly `vault-maintain`
files it into `SOURCES/`. It also:

- reads the post's permalink for the full text (the bookmark list cuts long posts at
  "Show more") and the author's own self-reply chain (within 24 hours; not their replies to other people), as a `## Thread` section;
- when the post and thread are thin (under 150 characters once URLs are stripped) and link
  off X, adds the linked article under `## Linked article`, fetched with
  `npx defuddle parse <url> --md`; `--no-thread` skips the permalink read;
- downloads images (and video posters) from X's media CDN to `SOURCES/attachments/` and
  embeds them as `![[SOURCES/attachments/…]]` (`![name](attachments/name)` in the markdown style); non-markdown files never go in the inbox,
  because `vault_maintain.py` flags them and a flag keeps the nightly PR open;
- skips a post already in `SOURCES/` or `00.INBOX/` by `post_id`, or by `source` URL for old
  clips, before fetching anything.

**How it writes.** Not into the live tree, and not through a PR: the inbox is the one
folder `inbox-not-empty` stops a PR leaving behind, and `vault-maintain` reads the inbox
from `origin/main`. It uses the vault's publish-then-reveal path (the same as
`memory_remember`): take the vault git lock (`~/.argus/kb-git.lock`, `flock`; `KB_GIT_LOCK` overrides it), commit in
a scratch worktree off `origin/main`, run the vault's local check, push `main` from there,
then fast-forward the live vault. A reveal that cannot happen (live vault on another branch,
or diverged) is a warning; the files are already on origin.

**Gated on the vault's check.** Before every push attempt (and again after a rebase onto a
competing push) it runs `bash scripts/check.sh` in the scratch worktree, on the exact commit
it is about to push. A failing check means nothing is pushed or written to the live vault: the
command exits 1 with `Ingest failed: the vault's local check failed ...`, the check's last 25
lines, and a `baseline:` line saying whether `origin/main` passes without the ingest files
(this ingest broke it) or fails too (main is already red). Nothing is held on disk, so the
next run offers the same bookmarks again. A check that runs past 15 minutes is killed and
counts as failed. A vault with no `scripts/check.sh` is pushed ungated, with a warning in the
report (argus-config#1020,
context#417).

**Screened per post.** Before the commit, each post's note and attachments are scanned with the
global pre-commit hook's gitleaks config (`X_INGEST_GITLEAKS_CONFIG`, default
`~/repos/config/scripts/public-safe.gitleaks.toml`, the file the hook itself reads). A post with a
hit is held: its files stay out of the commit, the rest of the batch publishes, and the report
names the post id and rule ids (`held <id>: cloudflare-id; not published`). The matched text is
never printed or stored. A held post is not in the vault, so the next run scrapes it again and
holds it again until its text changes. Nothing is bypassed: the hook still scans the commit. A
missing gitleaks or config refuses the publish rather than skipping the scan
(x-mcp#44).

Exit codes: 0 done, 1 error, 2 session expired (`import-cookies`). It is a one-shot
command: the daily timer that runs it ([Daily pull](#daily-pull-deploy-host-timer)), and the
`reference` memories made from the notes, are separate steps.

`bookmarks --out` still emits the older JSON export shape (now with the same full text, `links` and `quotedPost` as `scrape_bookmarks`); `ingest` does not use it.

### `save_post`: an agent saves a post it found

An agent that finds a post through `search_twitter`, `scrape_profile` or `scrape_timeline`
(each preview carries the post's `url`) can keep it:

```json
{ "name": "save_post", "arguments": { "postUrl": "https://x.com/<handle>/status/<id>", "thread": true } }
```

It is the ingest's own code path (`planIngest`, then `publishToVault`), fed one post instead of
the bookmarks list, so the note is identical to a bookmark's: `00.INBOX/x_<handle>_<post_id>.md`,
full text from the permalink, the author's self-reply thread (`"thread": false` skips it),
the linked article through `defuddle` when the post is thin, and images in
`SOURCES/attachments/`. A post the vault already holds (by `post_id` or `source` URL) is
reported `saved: false, reason: "already in the vault"` before X is opened. The `distil` step
then files the note into a reference memory on the next daily run, like any other.

- **Where it writes.** The vault in `X_MCP_VAULT`, else `CAIRN_VAULT_PATH`, else `~/cairn`.
  The tool takes no path argument. Set `X_MCP_VAULT` in the environment the server launches
  with to
  point it at a scratch clone.
- **From another machine.** Nothing extra: x-mcp runs only on the deploy host, and other
  machines reach it over `ssh -T <deploy-host> …`, so the call executes on the deploy host and
  writes that host's vault directly through publish-then-reveal. There is no cross-machine hand-off and no post-id
  queue.
- **What it may write.** Only `00.INBOX/x_*.md` and `SOURCES/attachments/x_*` (`assertSaveWrites`,
  checked before the publisher takes the vault lock). `test/read-only-contract.test.ts` pins
  which modules can write to the filesystem at all, and `test/tools.test.ts` pins `save_post` as
  the only tool that does.

## Daily pull (deploy host timer)

`systemd/x-daily-pull.{service,timer}` run the whole pipeline once a day on the deploy host at
02:10 AEDT: `cli daily-pull` runs `ingest --max 20`, then `distil --max 25`, so the notes and
memories are in place when `vault-maintain` runs at 03:15. The service has a one hour timeout
(ends 03:10) and no `Restart=`.

**Not installed by `deploy.sh`.** The units live here and nothing enables them; the owner does
that, below. Until then `vault-maintain` behaves exactly as before.

```bash
node ~/.argus/x-mcp/dist/cli.js daily-pull --vault ~/cairn   # the same thing the service runs
```

Exit codes: 0 done, 1 a step failed, 2 session expired.

- **Session expired** (ingest exits 2: `SessionError` or `BookmarksAuthError`). No retry. It
  makes sure exactly one open issue titled "Re-auth the agent X account" exists in the
  repository given by `--repo` (default `owner/repo`), labelled `needs:owner`, `mode:hitl`, `wave:later` and `type:chore` (it
  lists open issues first, matches the title exactly, re-adds `needs:owner` if an owner
  removed it, and files nothing when it already exists). It sends `type:chore` only if the
  repo has it, else the old `chore` label, else no type label, because gh creates a label
  the repo lacks off-palette. It skips distil and exits 2. The issue carries the re-auth steps from "Installing a
  session" above, with no `Mode:` or `Wave:` line in the body (the labels are the source), and its first comment gives the wave reason. If `gh` cannot reach GitHub the run still exits 2 and logs why.
- **Any other ingest failure** files no issue, still runs distil over posts already in the
  vault, and exits 1.
- **Volume.** One bookmarks pass a day, 20 bookmarks at most, and 25 posts distilled at most.
  Raise `--ingest-max`/`--distil-max` in the unit's `ExecStart` if a day's bookmarks exceed that.

Needs on the deploy host: the deployed `~/.argus/x-mcp` with a live session (`check` passes), `claude` in
`~/.local/share/fnm/aliases/default/bin`, memory-mcp's runtime (`~/.argus/hooks/mcp-memory-launch.sh`),
and `gh` signed in as the repo owner. The unit names every tool by absolute path because a user unit
sources no login profile.

### Installing and enabling (owner)

From a checkout at `origin/deploy` on the deploy host, after `deploy.sh` has built this version:

```bash
node ~/.argus/x-mcp/dist/cli.js check
# deploy.sh copies the units to ~/.argus/x-mcp/systemd/ and links them there, then reloads systemd
# (step 6/6). The links point at that copy, not at a checkout, so a CI job's workspace can be
# removed without breaking them. To link them by hand from the copy:
bash ~/repos/agent-memory/apps/x-mcp/scripts/link-units.sh ~/.argus/x-mcp/systemd ~/.config/systemd/user
systemd-analyze --user verify ~/.config/systemd/user/x-daily-pull.service ~/.config/systemd/user/x-daily-pull.timer
systemctl --user enable --now x-daily-pull.timer
systemctl --user list-timers x-daily-pull.timer
```

To try one run first, `systemctl --user start x-daily-pull.service` and read
`journalctl --user -u x-daily-pull.service`. To switch it off: `systemctl --user disable --now x-daily-pull.timer`.

## Distil into reference memories

Notes in `SOURCES/` are not searchable by agents: memory-mcp indexes `MEMORY/` only. `cli distil`
(`src/distil/`) makes them recallable by filing each X post under a per-subject `reference` memory.

```bash
# What would it write? Calls the claude CLI, writes nothing:
pnpm run cli distil --vault ~/cairn --dry-run --show

# Write it, through memory-mcp's memory_remember:
pnpm run cli distil --vault ~/cairn --max 25
```

- **Which posts.** Every X note in `SOURCES/` (the defined shape from `ingest`, and the older
  Web Clipper clips: `tags` has `twitter`, or `platform` is X) that no memory links yet. A post is
  done when any memory holds its `[[SOURCES/...]]` or `[title](../SOURCES/....md)` link (both are
  read), so a re-run only sees new posts and there is no state file. `--max` (default 25) bounds one run's model calls; the rest wait.
- **Subject matching.** One call to the `claude` CLI per post, shown the known subjects (slug,
  title, description) and the post as fenced, untrusted data. It returns a new subject or an
  update to a known one. An update makes a second call that rewrites the subject's summary.
- **The memory.** `MEMORY/reference_x_<slug>.md` (key `x-<slug>`, type `reference`, tag
  `x-distil`, topics from the hubs reference memories already use, default `ai-reference`): a
  title, a short summary, then `## Posts` with one `- [title](../SOURCES/....md) — @handle, date: gist` line
  per post (the older `- [[SOURCES/...]] — …` form is still read, see [Link style](#link-style)). A new post on a known subject updates that memory in place and adds its line.
- **The 4 KB cap.** The body is held to 3500 bytes. Over that, the oldest gists are dropped (a link
  never is). If the links alone no longer fit, the post opens `<slug>-2`, then `-3`.
- **How it writes.** It starts memory-mcp's stdio server (default `bash
  ~/.argus/hooks/mcp-memory-launch.sh`, or `--memory-command ...`) and calls `memory_remember`
  as an MCP client. It never writes a file under `MEMORY/`. `CAIRN_VAULT_PATH` is set to
  `--vault`, so the memory server mirrors into the vault the step read. A `failed` or
  `written-not-pushed` mirror status fails that write, and the post stays undone for the next run.
- **A slow or hung memory server.** Each write has `--write-timeout` seconds (default 120): a mirror
  commit runs a worktree, the vault gate and a push, which measured 30 to 60 s on a loaded host, so a
  shorter timeout cut off writes that succeeded. A
  timeout is retried once; after 3 timed-out calls in a row the run stops and the rest wait for
  the next run, so a hung server costs at most a few minutes, not the SDK's 60 s per post. A key the store
  already holds but the vault has not mirrored yet (`already exists`, e.g. an earlier write that
  timed out but landed) is also left for the next run: it is not overwritten, because the scan
  could not see its earlier entries, and the next run plans an update once the mirror syncs.
- **Trying it safely.** Point `--vault` at a scratch clone and `--memory-command` at a server
  backed by a scratch store. Writes against the live store are live memory writes.

Exit codes: 0 done, or every remaining failure is a post left for the next run (a timeout, an
already-stored memory, or something written alongside other failures); 1 only when nothing was
written and the cause is not transient (a write error, or the model failing every post). The last
journal line, `distil: exit N: ...`, says which.

## Configuration

`.env.example` lists every variable with a placeholder and the Bitwarden Secrets Manager (BWS)
key that supplies it (the secrets standard, argus-config `docs/instructions/secrets.md`). No value
is in this repository, a workflow or a repository secret.

On the deploy host, `deploy.sh` writes `~/.argus/x-mcp/.env` (mode 600) through
`scripts/render-runtime-env.sh`: `AUTH_DIR`, then each variable of `.env.example` read from the
`personal-machine-secrets` BWS project by argus-config's `render-env.sh` (the deploy copy at
`~/repos/config`, else `~/repos/argus-config` under its old name, or `RENDER_ENV=<path>`). The token is `BWS_ACCESS_TOKEN` in the runner's
environment or `~/.bws_token`; set `BWS_PROJECT_ID` when the host's machine account reads more than
one project. A key that is missing or empty fails the deploy and leaves the old `.env` as it was.

| Variable | BWS key | Purpose |
|---|---|---|
| `AUTH_DIR` | none (a path, written by `deploy.sh`) | Where the imported session is cached |
| `X_MCP_REAUTH_ADDRESS` | `X_MCP_REAUTH_ADDRESS` | The agent account's login email, shown in the re-auth issue |

Optional, not set by default: `PROXY_URL` / `PROXY_USERNAME` / `PROXY_PASSWORD`, BWS keys
`X_MCP_PROXY_URL` / `X_MCP_PROXY_USERNAME` / `X_MCP_PROXY_PASSWORD`. They are commented out in
`.env.example` because the render helper fails closed on every listed key; uncomment them in the
commit that creates the three BWS secrets. The server speaks MCP over stdio only.

**By hand** (no deploy): copy `.env.example` to `.env`, fill the values you need, and leave it
untracked (it is gitignored). The CLI reads the `.env` in its working directory.

The account's password stays in the password vault and is only ever typed by a human during
the browser sign-in that produces the cookie export. A login a person types is not a BWS key.

**The scrub scan.** `bash scripts/scrub-scan.sh` runs gitleaks' default rules plus the personal-data
rules in `.gitleaks.toml` (email, tailnet name and address, LAN address, AU mobile, Cloudflare ids) over
the tracked tree and prints `scrub-scan: pass (0 findings)`, or the rule and `file:line` of each hit, never
the value. The `Scrub` workflow runs the same scan on every push to `main`. `.gitleaks.toml` is a copy of
argus-config's `scripts/public-safe.gitleaks.toml`; a repo-specific allowlist goes inside the one rule it
silences, with a comment that says why.

## Tests

```bash
pnpm run test        # vitest
pnpm lint            # oxlint, type-aware
pnpm check           # typecheck, lint, then vitest: the local check
```

`pnpm check` (`scripts/check.sh`) is what CI runs on every push to `main` and on pull
requests, and what to run once before marking a PR ready (branch + PR: small
conventional commits on a branch, rebase-merged with `gh pr merge --rebase --delete-branch` once every check is green). It prints
`check: pass <short sha>` on success. Its three steps are `pnpm typecheck`, `pnpm lint` and `pnpm test`; a push scoped
by `ci-scope.sh` (below) still lints the whole tree. It resolves the repo root from its own path, so
`bash /path/to/x-mcp/scripts/check.sh` checks x-mcp's tree from any directory (another
repo's pre-push gate calls it that way). The gate takes the host-wide heavy lock (argus-config/1506 (argus-config#1506)): `scripts/check.sh` re-runs itself through `scripts/heavy-lock.sh`, so only one full check runs at a time on a host, whichever thread or CI job starts it, and it also waits while memory `some avg60` is 10 or more. A queued run prints `waiting for the host lock` and starts when the holder ends; it exits 75 without running once `HEAVY_LOCK_TIMEOUT` (3600 s) passes. `scripts/heavy-lock.sh` and `scripts/heavy-lock.lock` are vendored byte-for-byte from argus-config (its `scripts/sync-heavy-lock.sh` rewrites both; never edit them here), and `test/heavy-lock.test.ts` fails on a copy that no longer matches its lock.

### Lint

Oxlint is the only lint tool (x-mcp/9 (x-mcp#9)). `pnpm lint` runs
`oxlint --type-aware .` against `oxlint.config.mts` (`.mts` because the package is CommonJS); `oxlint`,
`@oxlint/plugins` and `oxlint-tsgolint` are pinned exactly, at the versions the other repos use. The rules are the
anti-slop subset vendored in `tools/oxlint/anti-slop/` (see its `UPSTREAM.md`; byte-identical to the shared config repo's copy,
which `test/lint-wiring.test.ts` checks by blob SHA): `no-chained-type-assertions`, `no-widen-then-assert` and
`no-conditional-empty-object-spread` at `error`, `no-module-mocking` at `warn` in tests only, plus
`typescript/no-floating-promises` at `error`. The directory carries its own `package.json` (`"type": "module"`) because the
vendored rules are ES modules and the root package is CommonJS. Test doubles that stand in for a large interface go
through `stub<T>()` in `test/stub.ts` instead of an `as unknown as` chain. To change a rule, edit `oxlint.config.mts`;
do not edit the vendored files.

`test/setup.ts` (a vitest `setupFiles` entry) yields one event-loop turn after every test. vitest 3.2.7 times a
worker-to-main RPC out after 60 s and the limit is not configurable, so a file of synchronous, process-spawning
tests (`spawnSync`, `execFileSync`) that blocks 60 s in total, as on a loaded CI runner, fails `pnpm test`
with `Timeout calling "onTaskUpdate"` although every test passed (x-mcp/14 (x-mcp#14)).
`test/event-loop-yield.test.ts` fails without the setup file. Keep a single test under 60 s.
`vitest.config.ts` also sets `hookTimeout` to 30 s, the same as `testTimeout`: a `beforeEach` that spawns git
(`test/save-post.test.ts`) took over the 10 s default in a 475 s whole-suite run on that runner.

CI minutes are cut three ways (argus-config/1591 (argus-config#1591),
x-mcp/11 (x-mcp#11)), all decided by `scripts/ci-scope.sh` in `ci.yml`'s
`Changes` job, and only when `main`'s own `CI` run of the commit before the push was green:

- **Docs-only skip**: a push that changes only `*.md` files and `docs/` skips `Check`.
- **Scoped unit tests**: a push that changes only `src/**/*.ts`, `test/**/*.ts` and docs still typechecks, but runs
  the unit tests with `CHECK_VITEST_ARGS="--changed <commit before the push> --passWithNoTests"` (`scripts/check.sh`
  passes it to vitest): only the tests that import a changed file, plus `test/read-only-contract.test.ts`, which
  reads `src/` by path and so would never be picked up. Any other changed path (a script, a JSON or `.mjs` fixture,
  `package.json`, the lockfile, a config, a systemd unit, a workflow) runs the whole suite, because a test can read
  those without importing them. Locally, `pnpm check` always runs everything unless you set `CHECK_VITEST_ARGS`
  (for example `--maxWorkers=1`).
- **Daily full run**: `daily-full.yml` calls `ci.yml` every day at 15:40 UTC (02:40 AEDT) and on demand, so every
  test runs at least once a day. The job `Daily full suite passed` is the run's verdict.

A PR, a `deploy` push, a manual run and the daily run always run `Check` in full. A hosted runner caches the pnpm
store (`setup-node`); the self-hosted runner keeps its own store. `CI` is never cancelled for a superseded push to
`main`: each `main` SHA keeps its own run. `test/ci-scope.test.ts` pins the scope script and the workflow wiring.

The README guard ([`readme-guard.yml`](.github/workflows/readme-guard.yml), logic in
[`.github/scripts/readme-guard.sh`](.github/scripts/readme-guard.sh), vendored from
argus-config/1147 (argus-config#1147)) runs on every push to `main`. It
fails a push that changes `package.json` scripts or `bin`, a workflow, a deploy or install script, an env template or
a CLI entry point without touching a README, unless a commit message carries `README: not needed because <reason>`.
Change the script in argus-config and re-copy it; do not edit it here.

The suites cover the bookmarks scraper's navigation, the `/i/history` landing and
tab selection, auth-redirect detection and empty-list short circuit; ad
detection matching its labels exactly; the ingest (note shape and file name, dedupe,
thread selection, thin-post expansion, image placement, and the publish step against a
throwaway git remote); the distil step (source and subject scanning, new vs update, link
insertion, the size cap and continuation pages, the model reply's validation, and the
memory_remember call over stdio against a stand-in server); cookie-import normalisation (sameSite spellings,
expiry formats, foreign-domain stripping, and refusing an export missing
`auth_token` or `ct0`); the ingest-compatible JSON shape; and the read-only tool
contract.

They do **not** drive a real browser. Everything past `page.goto` is X's live
DOM, so the scrapers are verified by running them against the real account, not
in CI.

## Caveats

This is browser automation against X's DOM. Expect it to break when X ships UI
changes, and treat empty results as "selectors moved" before "no data". Keep
request volumes modest — the account is a fresh one and X's anti-bot heuristics
are unforgiving of brand-new accounts behaving like scrapers.

## Link style

The vault moved from `[[wikilinks]]` to file-relative markdown links (context#426; the conversion is
context#432; argus#1128). `src/link-style.ts` holds the one switch, `LINK_STYLE`, now `markdown`. Readers
accept both forms (the `## Posts` parser, "is this post linked yet", the dry-run report), so a
half-converted vault is read correctly. The cutover was the one-line change of `LINK_STYLE`, pushed in the
same window as the vault's; to undo it, set it back to `wikilink`, which is safe in either vault state
because the readers take both. In the markdown style a `## Posts` line is `- [<post title>](../SOURCES/<file>.md) — gist` and
an image embed is `![<file>](attachments/<file>)`. The link path is percent-encoded the way the vault's
own `markdown_link` writer encodes it, so a source whose file name holds a space, a bracket, a
parenthesis, `%` or `#` is still written as a working link and read back decoded.
