# x-mcp

Read-only X/Twitter MCP server. Its reason to exist is one tool —
`scrape_bookmarks` — which reads the bookmarks of the signed-in agent X account
so `inbox-process` has something to synthesise wiki pages from. It never writes
to X. One tool, `save_post`, writes a local note into the cairn vault (see
"`save_post`" below).

## Provenance — vendored snapshot, not a subtree

Taken from [`Barresider/x-mcp`](https://github.com/Barresider/x-mcp) at commit
`77817e4898367d5f00f59f79621b46ae71b180fb` (MIT). This is a **vendored
snapshot**, not `git subtree add`: there is no intention to pull from upstream
again or push back to it, so a `git-subtree-*` trailer would advertise a
relationship that does not exist. Provenance lives here and in `NOTICE`, which
carries the full statement of changes. `LICENSE-MIT` holds the upstream MIT
text; the changes in this repository are Apache-2.0 (`LICENSE`).

Upstream was last pushed 2026-01-26 and has 9 stars. It is a Playwright scraper
against X's DOM, so **selector rot is a matter of when, not if** — when a tool
starts returning empty results, suspect `data-testid` changes before suspecting
auth.

## Why it was vendored rather than used as-is

Upstream registers `bookmark_post` and `unbookmark_post`, which *add* a
bookmark to a post URL you already have; nothing in upstream reads the
bookmarks list back, and nothing navigates to `/i/bookmarks`. The read side is
`src/scrapers/bookmarks-scraper.ts`, written here.

The alternatives were weighed and rejected:

| Candidate | Rejected because |
|---|---|
| `nzjrs/twittermcp` | Official X API. The free tier closed to new developers in Feb 2026 and bookmarks bill per read; it also needs a new X developer app and would strand the username/password secrets already provisioned. |
| `p0ki/x-bookmarks-mcp` | Reads a `twitter-web-exporter` JSON file, never X itself — keeps the manual export step the agent account was created to remove, and duplicates `x_bookmarks_ingest.mjs`. |
| `tweetsmash-mcp` | Third-party SaaS custody of the bookmarks; a hosted service would hold the account session outside this machine. |

## Read-only is the point, and it is enforced

The agent account is an extraction source. Upstream's 14 mutation tools
(`tweet`, `thread`, `reply_to_post`, `quote_tweet`, `like_post`,
`retweet_post`, `bookmark_post`, the comment mutations, …) and the behaviours
backing them were **not vendored** — deleted, not merely unregistered, so there
is no code path to re-expose by accident.

`src/tools.ts` holds the tool surface as plain data, and `test/tools.test.ts`
fails if a write verb reappears in it. If you re-vendor from upstream, that test
is what stops the write tools coming back with it.

Each tool's input is defined once, as a Zod schema in `TOOL_INPUTS`; the JSON
Schema that `tools/list` advertises is derived from it (`z.toJSONSchema`,
`io: "input"`), so never hand-write an `inputSchema`.
`test/tool-schemas.test.ts` probes every advertised bound and default against
the parser, and compares the surface with the hand-written one it replaced
(`test/fixtures/tools-list-before.json`).

## stdout is the JSON-RPC channel

Upstream logged scraping progress with `console.log`. Under the stdio transport
that writes into the JSON-RPC stream and corrupts it. Every `console.log` in the
vendored sources was rewritten to `console.error`. **Never reintroduce
`console.log` in `src/`** — the CLI's one deliberate stdout write is
`process.stdout.write` in `cli.ts`, which is the JSON payload itself.

## Authentication

Session state is supplied by the operator outside this tree and is never stored or printed here. Its file is written at 0600 and its values are never logged.

## Bookmarks live at `/i/history`

X moved Bookmarks under History. `/i/bookmarks` redirects to `/i/history`, which
opens on a **Bookmarks** tab with a **Likes** tab beside it; the timeline is
`aria-label="Timeline: Bookmarks"` and the article markup is unchanged.
`scrapeBookmarks` therefore:

- follows the redirect and accepts either path as the bookmarks timeline;
- clicks the Bookmarks tab if Likes is the selected one (same articles, wrong
  data otherwise);
- throws `BookmarksAuthError` only for a login or onboarding redirect, via the
  `isSignedOutUrl` check that `getAuthenticatedPage` already uses; any other
  landing is a `BookmarksLandingError`, which deliberately does not tell the
  operator to re-authenticate.

The original check was `landed.includes("/i/bookmarks")`, so any move by X read
as an expired session even with a live one. Don't reintroduce a "landed where I
expected" auth test; test for the signed-out URLs instead.

Ad detection (`isAdElement`) uses `:text-is("Ad")`/`:text-is("Promoted")`.
Playwright's `:has-text()` is a case-insensitive *substring* match, so the old
`span:has-text("Ad")` matched any span containing "ad" and silently dropped real
bookmarks as ads.

## Ingest into cairn

`cli ingest --vault <dir>` (`src/ingest/`) is the bookmarks-to-vault path; README.md has the
usage. The decisions behind it, so they are not re-litigated:

- **Write path: publish-then-reveal, not branch + PR** (`src/ingest/publish.ts`). Files go to
  `00.INBOX/`, which `inbox-not-empty` stops a PR leaving behind, and `vault-maintain` only reads
  the inbox from `origin/main`. Writing into the live tree first is a sync race. Never write a
  note into the vault directly from this package.
- **Gated on the vault's own check.** `publishToVault` runs `scripts/check.sh` on the commit
  before each push and throws `CheckFailedError` (nothing pushed, live tree untouched) on a failure
  or a timeout. `baselineVerdict` reruns it on the commit's parent only after a failure, to say
  whether main was already red. A vault without the script is pushed with `checkSkipped` set, never
  silently. Do not bypass it.
- **Media never enter the inbox.** `vault_maintain.py` flags non-markdown files and folders
  there, and a flag keeps the nightly PR open. Images go straight to
  `SOURCES/attachments/x_<handle>_<post_id>_<n>.<ext>` in the same commit as the note.
- **Dedupe before any network work**, on `post_id` and on the normalised `source` URL (old
  clips have only the URL; x.com, twitter.com, www and query strings count as one). The file
  name `x_<handle>_<post_id>.md` is lowercased by handle.
- **`post_id` is a quoted string** in the frontmatter; a 19-digit id is not a safe YAML number.
- **The bookmark list truncates long posts** at X's "Show more". The permalink copy wins
  when it is longer (`fuller` in `plan.ts`). Emoji are `<img alt>` in X's DOM and `textContent`
  drops them; known and not fixed.
- **The thread is the author's self-reply chain** (`selectThread`): the run of the author's
  posts straight after the saved post on its permalink page, in page order, with no one else's
  post in between, each later than the last and within 24 hours. The author answering another
  user sits under that user's reply, so it ends the chain and is not part of the note. The
  page gives no reply-to field, so page order is the only signal; if the saved post is not on
  the page there is no thread.
- **Note metadata** (`source-file.ts`): `published` and the header date are Australia/Sydney
  with the offset (`+11:00` or `+10:00`); no `bookmarks` metric, because the page cannot show
  one and a written 0 was false; the title is whole sentences up to 80 characters, else a
  word-boundary cut with an ellipsis; `links:` and `## Links` hold every off-X URL in the post
  and its thread, t.co expanded by `resolveShortLink` (a HEAD per hop, never the page); command
  lines (`npx`, `pnpm add`, `git clone`, …) are fenced as `sh`.
- **`--dry-run` is read-only on the vault** and fetches no images; it still reads X.
- **Session expiry** exits 2 (`SessionError`/`BookmarksAuthError`) so the caller can tell it
  from a failure; filing the re-auth issue is `daily-pull`'s job (`src/daily/`), not this command's.

## Distil into reference memories

`cli distil --vault <dir>` (`src/distil/`); README.md has the usage. Decisions, so they are not
re-litigated:

- **Write path: `memory_remember` over memory-mcp's stdio server**, as an MCP client
  (`src/distil/writer.ts`). It is the sole sanctioned write path; going through it keeps the
  store row, the mirror file, `topics:`, the commit, the push and the 4 KB handling in one place.
  An update carries `reason`, which memory-mcp requires. Never write a `MEMORY/` file from here.
- **"Done" is a link, not a state file.** A post is distilled when any memory links its
  `[[SOURCES/...]]` target, or by a markdown link to its `.md` file (both read; `src/link-style.ts`
  sets which one is written). Nothing needs cleaning up when a run dies half way; a failed write
  leaves its posts undone and the next run retries them. There is deliberately no "skip" decision:
  a saved post always lands somewhere.
- **The model picks the subject; code owns everything else.** The `claude` call returns JSON only
  (tools off, no MCP, no settings, no session file). Code validates it, refuses an update to a
  subject that does not exist, and turns "new" naming an existing subject into an update. Post
  text is fenced as untrusted data in the prompt. The body, the links and the size cap are built
  in code, so a long summary cannot push a link off the page.
- **Only `reference_x_*` pages are updated.** A post is never merged into a hand-curated reference
  memory. If the same subject exists there too, there will be two pages; merging them is a human job.
  Sections added by hand after `## Posts` are kept; the title, summary and post lines are the
  step's, and a hand edit to them is overwritten by the next update (git has the history).
- **Continuation pages.** When a subject's links alone pass the cap, the post goes to `<slug>-2`
  (then `-3`), described as continuing the first.

## Daily pull

`cli daily-pull` (`src/daily/`) and `systemd/x-daily-pull.{service,timer}`; README.md has usage
and the owner's install steps. Decisions, so they are not re-litigated:

- **Built, not enabled.** `deploy.sh` does not install the units. Enabling is the owner's step.
- **A command that runs the steps as children**, not a shell script: `ingest` and `distil` keep
  their own exit codes (`spawnCliStep`), and the orchestration is a function over injected deps so
  the expiry path is tested without X, `gh` or a clock.
- **Expiry is not retried.** Ingest exit 2 ensures the single open "Re-auth the agent X account"
  `needs:owner` issue (`ensureReauthIssue`: list open issues, exact title match, create only when
  absent; a `gh` failure throws and never files a duplicate), skips distil and exits 2. Any other
  ingest failure still distils what is in the vault and exits 1. The unit sets no `Restart=`.
- **02:10 AEDT, one hour timeout.** It ends by 03:10, ahead of `vault-maintain` at 03:15.
  `Before=vault-maintain.service` records the order; the start time and timeout are what enforce it.
- **Cap:** 20 bookmarks and 25 distilled posts a day, set on the unit's `ExecStart`.
- `test/daily/units.test.ts` runs `systemd-analyze verify` over a copy with `%h` pointed at a scratch
  directory (a CI runner has no deployed node), and skips when `systemd-analyze` is absent.

## `save_post`

A tool an agent calls to keep a post it found. Decisions, so they are not re-litigated:

- **It is the ingest, fed one post** (`src/save-post.ts`): `planIngest` then `publishToVault`,
  with the permalink read by `scrapePermalink` standing in for the bookmarks list. Do not
  fork the note shape, dedupe or write path; change them in `src/ingest/` and both follow.
- **Input is a post URL**, not a post object: the discovery tools return `url`, and the
  permalink is the only source of full text. `handle` may be absent (`/i/web/status/<id>`).
- **The vault is not an argument.** `X_MCP_VAULT`, else `CAIRN_VAULT_PATH`, else `~/cairn`,
  so a caller cannot aim the tool at another path.
- **Write allow-list and contract.** `assertSaveWrites` admits only `00.INBOX/x_*.md` and
  `SOURCES/attachments/x_*`. `tools.ts` keeps `LOCAL_WRITE_TOOLS` (exactly `save_post`) apart
  from `READ_ONLY_TOOLS`; `test/read-only-contract.test.ts` fails if any other module starts
  writing files or driving page input. Anything that would mutate X stays an owner question.
- **Dedupe first**, by `post_id` then `source` URL, before a browser is opened.

## Workspace placement and deployment

The repo root is the package: one pnpm project with its own `pnpm-lock.yaml`.

- `main` is the integration branch, reached by rebase-merged PRs: a push to `main` deploys nothing.
  CI on a push to `main` is scoped (`scripts/ci-scope.sh`: docs-only skips `Check`; src and test
  `.ts` only runs `vitest --changed` plus `test/read-only-contract.test.ts`, which reads `src/` by
  path), and `daily-full.yml` runs the whole suite daily. A test that reads a file without importing
  it must either be added to the scoped always-run step in `ci.yml` or read a path `ci-scope.sh`
  does not scope.
- `deploy` moves only by a promotion from `main`. That push runs `deploy.yml` on the deploy runner,
  which runs `deploy.sh`, and cuts no version: what is live is the `deploy` head SHA.
- `deploy.sh` refuses off the configured deploy host (`require-deploy-host.sh`) and unless the
  checkout is exactly `origin/deploy` (`scripts/require-deploy-checkout.sh`).
- The daily-pull units in `systemd/` are linked from a checkout of this repo on the deploy host
  (README, "Installing and enabling").

## Checks and pushing

Branch + PR: work on a branch off `origin/main` in your own worktree, push small conventional
commits regularly, open a draft PR on the first push. Run `pnpm check` (`scripts/check.sh`:
typecheck, oxlint, then the unit tests; it prints `check: pass <short sha>`) once before marking the
PR ready. Rebase onto `origin/main` when it moves and push with `--force-with-lease` (own PR branch
only). Merge with `gh pr merge --rebase --delete-branch` once every check on the head SHA is green.
No direct pushes to `main`. CI runs the same check on every PR and every push to `main`.
