#!/usr/bin/env bash
# The local check: what CI runs on every push to main, run before a push
# (argus-config#1179, trunk-based development). Typecheck, lint (oxlint, x-mcp#9), then the
# unit tests.
# Prints `check: pass <short sha>` on success; any failure exits non-zero and names the
# step. CHECK_VITEST_ARGS goes to the unit tests: CI sets it to scope a push to main to the
# tests the push touches (scripts/ci-scope.sh), and a person can set --maxWorkers=1.
set -euo pipefail

# The root comes from this script's own path, never the caller's cwd: the vault's pre-push
# gate runs it from another repo's checkout (x-mcp#8).
builtin cd "$(dirname "${BASH_SOURCE[0]}")/.."

# One full check at a time per host (argus-config#1506): two overlapping gates made
# systemd-oomd kill agent scopes. The re-exec waits for the host lock (HEAVY_LOCK_TIMEOUT,
# default 3600 s, then exit 75) and runs this script with HEAVY_LOCK_HELD=1 so it does not
# wait again. scripts/heavy-lock.sh is vendored from argus-config.
if [ "${HEAVY_LOCK_HELD:-}" != 1 ]; then
  HEAVY_LOCK_TIMEOUT="${HEAVY_LOCK_TIMEOUT:-3600}"
  export HEAVY_LOCK_TIMEOUT
  exec bash "$PWD/scripts/heavy-lock.sh" bash "$PWD/scripts/check.sh" "$@"
fi

echo "check: step 1/3 pnpm typecheck" >&2
pnpm typecheck || {
  echo "check: FAIL at step 1/3 (pnpm typecheck)" >&2
  exit 1
}

echo "check: step 2/3 pnpm lint" >&2
pnpm lint || {
  echo "check: FAIL at step 2/3 (pnpm lint)" >&2
  exit 1
}

echo "check: step 3/3 pnpm test" >&2
# shellcheck disable=SC2086
pnpm test ${CHECK_VITEST_ARGS:-} || {
  echo "check: FAIL at step 3/3 (pnpm test)" >&2
  exit 1
}

echo "check: pass $(git rev-parse --short HEAD)"
