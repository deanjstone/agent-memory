# Direct deploy: the pattern, with a worked example

A deploy runs on a homelab deploy runner, from a push to `deploy`, and passes no secret into any step.
Values that a deploy needs live in Bitwarden Secrets Manager (BWS). The deploy host reads them with its
own read-only token, from `~/.bws_token`, through `scripts/bws-env.sh` or the same file read in code. No
step in the workflow is handed a token, so a leaked workflow log or a `workflow_dispatch` input holds no
credential.

This direct-deploy pattern was applied here in memory-mcp#156.

## The pattern

1. **Trigger on `deploy` only.** `on: push: branches: [deploy]` plus `workflow_dispatch`. A `main` merge
   deploys nothing; the owner's Approve on the ops-hub promotion card fast-forwards `deploy`.
2. **Filter the ref in every job.** `if: github.ref == 'refs/heads/deploy'`. A runner cannot filter by
   branch, so this line is the filter.
3. **Run on the deploy runner.** `runs-on: [self-hosted, homelab, deploy]`, the deploy-only label, never a
   repository variable.
4. **Pass no secret.** No `secrets.*` in any step except `GITHUB_TOKEN` where a step needs to publish to
   this repo. In particular no `BWS_ACCESS_TOKEN`.
5. **Read BWS on the host.** A host-side script reads the host's token from `~/.bws_token`
   (`BWS_ACCESS_TOKEN=...`, with or without `export `), fetches each value by its key name (`<REPO>_<KEY>`), gives the command only
   the values it needs, and fails closed on a missing, empty or duplicate key, printing the key name and
   never a value.
6. **Queue, do not cancel.** `concurrency: { group: <name>, cancel-in-progress: false }`. Each run deploys
   the tip of `deploy`, so a newer run supersedes an older one without losing anything.

The host needs `bws` and `jq` on its `PATH` (`~/.local/bin` is added by the scripts) and a `~/.bws_token`
file readable by the runner's user, mode `600`. The token is never printed, never put on a command line
(`bws` reads it from its environment), and never in a workflow file.

## Worked example: this repo's Worker deploy

`.github/workflows/deploy.yml`, job `worker`, does three things:

| Step | What it runs | Host-side read |
|---|---|---|
| Render the wrangler config | `pnpm exec tsx scripts/render-wrangler.ts` | `~/.bws_token` read in code, `MEMORY_MCP_D1_DATABASE_ID`, `MEMORY_MCP_CF_ACCOUNT_ID` |
| Apply D1 migrations | `bash scripts/bws-env.sh MEMORY_MCP_CF_D1_TOKEN=CLOUDFLARE_API_TOKEN MEMORY_MCP_CF_ACCOUNT_ID=CLOUDFLARE_ACCOUNT_ID -- pnpm exec wrangler d1 migrations apply DB ...` | `~/.bws_token` via `bws-env.sh` |
| Deploy the Worker | `bash scripts/bws-env.sh MEMORY_MCP_CF_API_TOKEN=CLOUDFLARE_API_TOKEN ... -- pnpm exec wrangler deploy ...` | `~/.bws_token` via `bws-env.sh` |

Each wrangler step gets only the Cloudflare token it needs, as `CLOUDFLARE_API_TOKEN` for that one command.
The workflow sets no `env:` with a token. The wiring is pinned by `test/node/directDeploy.test.ts` and
`test/node/deployBranch.test.ts`: the tests fail if a token returns to a step.

To reproduce the pattern in another repo: copy the three-step shape, change the key names, and keep the
test that greps the workflow for `secrets.` and `BWS_` (see `test/node/directDeploy.test.ts`).

### Owner steps for this change

1. Confirm the deploy host has the token file, without printing it:
   `test -s ~/.bws_token && echo present`. Expected output: `present`. Effect: none. Time: under a minute.
2. After the next green `deploy` run on the new workflow, optionally delete the now-unused repository
   secret: `gh secret delete BWS_ACCESS_TOKEN -R deanjstone/agent-memory`. Effect: removes the token from
   GitHub. Only after step 1 and a green run.
   Time: under a minute.

If step 1 is absent, the next deploy fails at its first step: `render-wrangler` or `bws-env` exits 1 naming
the missing token, before any Cloudflare call. Nothing is deployed and nothing is migrated.

## Rollback

Rolling back never force-pushes `deploy`. Two routes, both by promotion:

1. **Revert on `main`, then promote.** Open a PR that reverts the bad commit, merge it with a rebase merge,
   then the owner promotes the new `main` SHA to `deploy` on the ops-hub card. The workflow deploys that SHA.
2. **Hub rollback card.** The ops-hub rollback card dispatches the deploy at an earlier `deploy` SHA. Use it
   when the last good SHA is known and no code change is needed.

Never force-push `deploy`. A failed deploy is a red `deploy`-push run; the migrations run before
`wrangler deploy`, so a failed migration stops the job and the old Worker keeps serving the old schema.

A break-glass manual deploy (`pnpm run deploy`, `wrangler`) is for a dead hub or runner only, from a checkout
at `origin/deploy`, and needs the owner's live approval of the exact command.
