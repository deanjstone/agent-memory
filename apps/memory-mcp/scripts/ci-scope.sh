#!/usr/bin/env bash
# What may a push to main skip in .github/workflows/ci.yml? (homelab#483, argus-config#1586 pattern)
#
# Usage: scripts/ci-scope.sh      (from a checkout of the pushed SHA)
# Env:   EVENT_NAME, REF            the workflow's event and ref
#        BEFORE, SHA                the push's before commit and pushed commit
#        GITHUB_REPOSITORY, GH_TOKEN (needs `actions: read`), GITHUB_OUTPUT
#        CI_WORKFLOW                the workflow file whose runs prove the before commit (default ci.yml)
#
# Writes two answers, `docs_only=true|false` and `scoped=true|false`, and always exits 0, so a
# failure here runs the full check instead of failing the push. Both are false unless all of
# these hold:
#   - the run is a push to main (a PR, a deploy push, the daily run and a manual run never skip
#     or scope);
#   - at least one file changed in BEFORE..SHA;
#   - every push run of CI_WORKFLOW on main for BEFORE finished with success, and at least one
#     exists. A docs-only or scoped SHA is then a tested tree plus a small change, so a red or
#     unfinished parent is never hidden behind a green child (a scoped run only reruns the tests
#     the push touches, so it would not rerun the parent's failure).
# Then:
#   docs_only=true  every file is a `*.md` file or under the top-level docs/ (a rename counts both
#                   its old and new path). Check is skipped: no test in this repo reads a markdown
#                   file or docs/ of the repo itself (the .md files its tests read are built in
#                   temporary vaults).
#   scoped=true     not docs-only, and every file is a `src/**/*.ts` file, a `test/node/*.test.ts` or
#                   `test/workers/*.test.ts` file, markdown or under docs/. Check still typechecks,
#                   builds and runs the smoke test, and runs only the unit tests `vitest --changed`
#                   finds through the import graph. Anything a test reads without importing it (a
#                   script it spawns, a fixture, a setup file, a config, the lockfile, a migration, a
#                   workflow) is not in that list, so such a push runs the whole suite. The daily run
#                   (daily-full.yml) runs the whole suite once a day either way.
set -uo pipefail

emit() { # <docs_only> <scoped> <why>
  echo "ci-scope: docs_only=$1 scoped=$2 ($3)"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "docs_only=$1" >> "$GITHUB_OUTPUT"
    echo "scoped=$2" >> "$GITHUB_OUTPUT"
  fi
  exit 0
}

event="${EVENT_NAME:-}"
ref="${REF:-}"
before="${BEFORE:-}"
sha="${SHA:-}"
workflow="${CI_WORKFLOW:-ci.yml}"

docs_pattern='(\.md$|^docs/)'
scoped_pattern='(\.md$|^docs/|^src/.*\.ts$|^test/(node|workers)/[^/]+\.test\.ts$)'

[[ "$event" == push && "$ref" == refs/heads/main ]] || emit false false "only a push to main can take it, not $event on $ref"
[[ "$before" =~ ^[0-9a-f]{40}$ && "$before" != "0000000000000000000000000000000000000000" ]] \
  || emit false false "no usable before commit ('$before')"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || emit false false "no pushed SHA"

git fetch --no-tags --depth=1 origin "$before" 2> /dev/null \
  || emit false false "the checkout cannot fetch the before commit $before"
if ! changed=$(git diff --no-renames --name-only "$before" "$sha"); then
  emit false false "the push range could not be diffed"
fi
[[ -n "$changed" ]] || emit false false "the push changed no files"

if other=$(grep -vE "$scoped_pattern" <<< "$changed"); then
  echo "Neither docs nor source and tests:"
  echo "$other"
  emit false false "the push changed code or config the import graph does not cover"
fi
docs_only=false
scoped=true
if ! grep -qvE "$docs_pattern" <<< "$changed"; then
  docs_only=true
  scoped=false
fi

repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
url="https://api.github.com/repos/$repo/actions/workflows/$workflow/runs?head_sha=$before&event=push&branch=main&per_page=100"
if ! response=$(curl -fsS \
  -H "Authorization: Bearer ${GH_TOKEN:-}" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "$url") || ! jq -e '.workflow_runs | type == "array"' <<< "$response" > /dev/null 2>&1; then
  emit false false "main's runs of $before could not be read"
fi

total=$(jq '.workflow_runs | length' <<< "$response")
good=$(jq '[.workflow_runs[] | select(.status == "completed" and .conclusion == "success")] | length' <<< "$response")
(( total > 0 )) || emit false false "main has no $workflow run of $before"
(( good == total )) || emit false false "main's $workflow runs of $before are not all green ($good of $total)"

echo "Changed files:"
echo "$changed"
if [[ "$docs_only" == true ]]; then
  emit true false "only docs changed, and main's $workflow runs of $before were green"
fi
emit false true "only source and tests changed, and main's $workflow runs of $before were green"
