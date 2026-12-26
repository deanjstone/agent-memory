#!/usr/bin/env bash
# The local check: what CI runs on every push to main, run before a push
# (argus-config#1179, trunk-based development). Typecheck, lint, build, the reindex smoke
# test, then the unit tests. Prints `check: pass <short sha>` on success; any failure
# exits non-zero and names the step.
#
# The tests start workerd, so on a small machine run them single-worker:
#   CHECK_VITEST_ARGS=--maxWorkers=1 pnpm check
set -euo pipefail

# The root comes from this script's own path, never the caller's cwd: another repo's
# pre-push gate runs it from its own checkout (memory-mcp#6).
builtin cd "$(dirname "${BASH_SOURCE[0]}")/.."

# One full check at a time per host (argus-config#1506): two overlapping gates made
# systemd-oomd kill agent scopes. The re-exec waits for the host lock (HEAVY_LOCK_TIMEOUT,
# default 3600 s, then exit 75) and runs this script with HEAVY_LOCK_HELD=1 so it does not
# wait again. scripts/heavy-lock.sh is vendored from argus-config.
if [ "${HEAVY_LOCK_HELD:-}" != 1 ]; then
  exec bash "$PWD/scripts/heavy-lock.sh" bash "$PWD/scripts/check.sh" "$@"
fi

echo "check: step 1/5 pnpm typecheck" >&2
pnpm typecheck || {
  echo "check: FAIL at step 1/5 (pnpm typecheck)" >&2
  exit 1
}

# Oxlint, type-aware, after typecheck so the generated worker-configuration.d.ts exists
# (memory-mcp#10). Warnings (no-module-mocking in tests) do not fail it; errors do.
echo "check: step 2/5 pnpm lint" >&2
pnpm lint || {
  echo "check: FAIL at step 2/5 (pnpm lint)" >&2
  exit 1
}

echo "check: step 3/5 pnpm build" >&2
pnpm build || {
  echo "check: FAIL at step 3/5 (pnpm build)" >&2
  exit 1
}

# The built CLI against a scratch store: proves the entrypoint is wired, which the unit
# suite cannot (context#174 section D).
echo "check: step 4/5 scripts/reindex-acceptance.sh" >&2
bash scripts/reindex-acceptance.sh || {
  echo "check: FAIL at step 4/5 (scripts/reindex-acceptance.sh)" >&2
  exit 1
}

echo "check: step 5/5 pnpm test" >&2
# shellcheck disable=SC2086
pnpm test ${CHECK_VITEST_ARGS:-} || {
  echo "check: FAIL at step 5/5 (pnpm test)" >&2
  exit 1
}

echo "check: pass $(git rev-parse --short HEAD)"
