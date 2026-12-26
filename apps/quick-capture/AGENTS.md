# quick-capture

## Project

Phone-first PWA and Express API that records a capture: a note in the CORTEX inbox, or a memory written through memory-mcp for `vault: context`. Runs on homelab at `:3850` over Tailscale. `server/` is the Express + Supabase API, which also serves the `web/` build (React 19, Vite, Tailwind). Split out of `deanjstone/homelab` `services/quick-capture/` (homelab#228).

See `README.md` for the capture schema and the `vault: context` memory contract.

## Layout

```
server/   Express API, vitest tests (server/test)
web/      React PWA (Vite)
deploy.sh builds both halves and rsyncs them to ~/.argus/quick-capture on homelab
scripts/  check.sh (the local gate, `pnpm run check`), promote.sh (move the deploy branch), require-deploy-checkout.sh (deploy.sh's guard), scrub-scan.sh (the private-value scan; rules in .gitleaks.toml), ci-docs-only.sh (what a push to main may skip or scope), ci/ (install-gitleaks.sh; release-gate.sh, release-with-retry.sh: used by release.yml, release-proof.sh: vendored, unused; vendored from argus-config with release-scripts-check.sh and release-scripts.lock, synced and never edited here)
links.json  the myargus links registry, vendored from deanjstone/frontend (with {server,web}/src/lib/links*.ts, link-check.sh and link-check-config.mjs); `bash scripts/vendor-links.sh vX.Y.Z` re-vendors the link check
docs/deploy-branch.md  how production changes: promotion, replay, rollback, break-glass
```

The systemd unit (`quick-capture.service`) and first-time `install.sh` live in `deanjstone/homelab` at `services/quick-capture/`, not here.

## Commands

```bash
pnpm run check              # the one local gate (scripts/check.sh): run it before every push to main
pnpm install && pnpm lint   # oxlint, type-aware; needs server/ and web/ installed too
cd server && pnpm install && TZ=Australia/Brisbane pnpm test && pnpm typecheck
cd web && pnpm install && pnpm test && pnpm run build
bats test-deploy.bats
bats test-check.bats
bats test-release.bats
bats test-ci-docs-only.bats
```

Tests need `TZ=Australia/Brisbane` (they assert `+10:00` timestamps).

## Rules

- The running service runs from `~/.argus/quick-capture`, never a checkout. Production changes only from the `deploy` branch: the owner's Approve on the ops-hub promotion card moves it, and `.github/workflows/deploy.yml` runs `deploy.sh` on the homelab runner. A `main` merge deploys nothing. `.github/workflows/release.yml` cuts the version on the same `deploy` push (semantic-release, nothing committed back; `docs/deploy-branch.md`). See `docs/deploy-branch.md`.
- `deploy.sh` is break-glass by hand: it refuses unless the checkout is exactly `origin/deploy`, and an agent never runs it, nor creates or pushes `deploy`, without the owner's live approval of the exact command.
- A URL for a myargus or tailnet host comes from the links registry builders (`server/src/lib/links.ts`, `web/src/lib/links.ts`), never a literal; an env var may override an origin only. `bash scripts/link-check.sh --mode block` must pass (it is `check.sh` step 6). Never edit a vendored registry file: change it in `deanjstone/frontend`, then run `scripts/vendor-links.sh`.
- pnpm is pinned in the root `package.json` only. Do not add `packageManager` to `server/package.json`: `deploy.sh` rsyncs it and its lockfile to homelab.
- Secrets (`SUPABASE_SERVICE_ROLE_KEY`) stay in `.env` on homelab, never committed; `.env.example` is the template. Both Supabase values are in Bitwarden Secrets Manager under the same key names: read them by name, never print one.
- Keep the tree safe to publish: put no address, hostname, email, home directory or id in it (`bash scripts/scrub-scan.sh` must pass), keep every workflow except `deploy.yml` on `vars.CI_RUNS_ON` (default `ubuntu-latest`) with no secret but `GITHUB_TOKEN`, and never use `pull_request_target`.
- Branch + PR for every change.

## UI and UX work

For any UI or UX change in this repo, use the `design:*` skills from the `design@synced` plugin (enabled in `.claude/settings.json`):

- `design:design-critique` for hierarchy, usability and consistency review.
- `design:accessibility-review` (WCAG 2.1 AA) before handoff.
- `design:ux-copy` for labels, errors, empty states and CTAs.
- `design:design-system` when adding a token or pattern, so it matches the existing system.
- `design:design-handoff` when a screen is ready for an engineer to build.

If the harness is not Claude Code and cannot load the plugin, read the matching skill's checklist from the plugin if it is on disk, or do the same checks by hand against WCAG 2.1 AA. Say in the PR which checks ran and which did not.
