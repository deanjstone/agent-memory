#!/usr/bin/env bash
# The CI gate, run locally before every push to main (argus-config#1176, #1180).
# `pnpm run check` is what workers run and paste the last line of; CI runs this same
# command on every push to main, so the two cannot drift.
#
# Steps, in order (each installs from the lockfile first, which is a no-op when current):
#   1. root:   pnpm lint            oxlint, type-aware; needs server/ and web/ installed too
#   2. server: pnpm typecheck, pnpm test (TZ=Australia/Brisbane: the capture tests assert +10:00),
#              pnpm build
#   3. web:    pnpm test, pnpm run build   (build runs tsc --noEmit first, so it is the typecheck)
#   4. bats test-deploy-lock.bats, test-heavy-lock.bats (the cut leaves out the CI-wiring suites),
#      test-public-safe.bats and test-ci-docs-only.bats (ssh, rsync, npx, pnpm, systemctl and
#      hostname are stubbed; nothing reaches a real host). bats must be on PATH: apt
#      install bats.
#   5. scripts/scrub-scan.sh: gitleaks plus the personal-data rules over the tracked and new
#      files, so the tree holds no private value and stays safe to publish (quick-capture#23). Skipped with a note
#      when gitleaks is not on PATH.
#   6. scripts/link-check.sh --mode block: no hand-written app or tailnet host literal in code,
#      no retired host, repo config agrees with links.json, and the vendored registry is not behind
#      deanjstone/frontend's (quick-capture#5). Needs jq and node; the drift half is skipped with a
#      note when the upstream registry cannot be fetched.
#
# A push of server and web source and tests only runs scoped (CHECK_SCOPE_BEFORE, set by
# test.yml, below): steps 2 to 4 typecheck and run only the tests the push reaches, with no
# builds and no bats. The daily full run (daily-full.yml) runs everything (quick-capture#25).
#
# On success prints one line: `check: pass <short sha>`. Any failure exits non-zero and
# names the failing step.
set -euo pipefail

# The root comes from this script's own path, never the caller's cwd: another repo's
# pre-push gate runs it from its own checkout (quick-capture#22).
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# One full check at a time per host (argus-config#1506): two overlapping gates made
# systemd-oomd kill agent scopes. The re-exec waits for the host lock (HEAVY_LOCK_TIMEOUT,
# default 3600 s, then exit 75) and runs this script with HEAVY_LOCK_HELD=1 so it does not
# wait again. scripts/heavy-lock.sh is vendored from argus-config.
if [ "${HEAVY_LOCK_HELD:-}" != 1 ]; then
  exec bash "$PWD/scripts/heavy-lock.sh" bash "$PWD/scripts/check.sh" "$@"
fi

fail() {
  echo "check: FAIL at step $1 ($2)" >&2
  exit 1
}

# A scoped run (quick-capture#25): test.yml sets CHECK_SCOPE_BEFORE to the commit before a push
# that scripts/ci-docs-only.sh called scoped. Steps 2 to 4 then run only the tests the import
# graph reaches from the files that push changed, with no builds and no bats; the daily full run
# (daily-full.yml) runs everything. This script re-checks the files itself and runs the whole
# check on anything it cannot prove safe to scope: a file outside server/ and web/ source and
# tests (this pattern is the one in scripts/ci-docs-only.sh), a deleted file (no path names its
# dependents' tests), or a before commit it cannot read.
scoped=0
scope_server=()
scope_web=()
if [ -n "${CHECK_SCOPE_BEFORE:-}" ]; then
  scoped_pattern='(\.md$|^docs/|^server/(src|test)/.*\.ts$|^web/(src|test)/.*\.tsx?$)'
  if ! changed=$(git diff --no-renames --name-only "$CHECK_SCOPE_BEFORE" HEAD 2> /dev/null) || [ -z "$changed" ]; then
    echo "check: note: the changes since $CHECK_SCOPE_BEFORE could not be read, so the whole check runs" >&2
  elif grep -qvE "$scoped_pattern" <<< "$changed"; then
    echo "check: note: the push changed files the import graph does not cover, so the whole check runs" >&2
  elif [ -n "$(git diff --no-renames --diff-filter=D --name-only "$CHECK_SCOPE_BEFORE" HEAD)" ]; then
    echo "check: note: the push deleted a file, so the whole check runs" >&2
  else
    scoped=1
    # The two tests that read files by path, which no import edge ties to what they read.
    scope_server=("$PWD/server/test/links-vendored.test.ts")
    scope_web=("$PWD/web/test/v3-adoption.test.ts")
    while IFS= read -r file; do
      case "$file" in
        server/*.ts) scope_server+=("$PWD/$file") ;;
        web/*.ts | web/*.tsx) scope_web+=("$PWD/$file") ;;
      esac
    done <<< "$changed"
    echo "check: scoped to the changes since $CHECK_SCOPE_BEFORE: typecheck and the tests they reach; builds, bats and the rest wait for the daily full run" >&2
  fi
fi

echo "check: step 1/6 root install and pnpm lint" >&2
pnpm install --frozen-lockfile || fail "1/6" "pnpm install"
pnpm --dir server install --frozen-lockfile || fail "1/6" "server pnpm install"
pnpm --dir web install --frozen-lockfile || fail "1/6" "web pnpm install"
pnpm lint || fail "1/6" "pnpm lint"

if [ "$scoped" = 1 ]; then
  echo "check: step 2/6 server typecheck, related tests" >&2
  (cd server && pnpm typecheck) || fail "2/6" "server pnpm typecheck"
  (cd server && TZ=Australia/Brisbane pnpm exec vitest related --run --passWithNoTests "${scope_server[@]}") \
    || fail "2/6" "server vitest related"

  echo "check: step 3/6 web typecheck, related tests" >&2
  (cd web && pnpm exec tsc --noEmit) || fail "3/6" "web tsc --noEmit"
  (cd web && pnpm exec vitest related --run --passWithNoTests "${scope_web[@]}") \
    || fail "3/6" "web vitest related"

  echo "check: step 4/6 bats: skipped in a scoped run" >&2
else
  echo "check: step 2/6 server typecheck, test, build" >&2
  (cd server && pnpm typecheck) || fail "2/6" "server pnpm typecheck"
  (cd server && TZ=Australia/Brisbane pnpm test) || fail "2/6" "server pnpm test"
  (cd server && pnpm run build) || fail "2/6" "server pnpm run build"

  echo "check: step 3/6 web test, build" >&2
  (cd web && pnpm test) || fail "3/6" "web pnpm test"
  (cd web && pnpm run build) || fail "3/6" "web pnpm run build"

  echo "check: step 4/6 bats" >&2
  command -v bats > /dev/null || fail "4/6" "bats is not installed (apt install bats)"
  bats test-deploy-lock.bats || fail "4/6" "bats test-deploy-lock.bats"
  bats test-deploy-host-config.bats || fail "4/6" "bats test-deploy-host-config.bats"
  bats test-heavy-lock.bats || fail "4/6" "bats test-heavy-lock.bats"
fi

echo "check: step 5/6 scrub scan" >&2
if command -v gitleaks > /dev/null; then
  bash scripts/scrub-scan.sh || fail "5/6" "scripts/scrub-scan.sh"
else
  echo "check: note: gitleaks is not on PATH, so the scrub scan was skipped" >&2
fi

echo "check: step 6/6 link-check" >&2
bash scripts/link-check.sh --mode block || fail "6/6" "scripts/link-check.sh"

if [ -n "$(git status --porcelain)" ]; then
  echo "check: note: the working tree has uncommitted changes; this result is not for HEAD alone" >&2
fi
echo "check: pass $(git rev-parse --short HEAD)"
