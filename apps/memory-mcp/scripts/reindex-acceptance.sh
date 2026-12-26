#!/usr/bin/env bash
# context#174 section D's acceptance test: drop the store, rebuild from disk,
# no loss.
#
# Runs the built CLI rather than the vitest fake. The unit suite already proves
# the rebuild logic; this proves the entrypoint is wired, which is a different
# claim — dist path, argument parsing and backend selection all sit outside
# what a service-level test can reach, and a reindex nobody can invoke is not a
# reindex.
#
# `--scratch` points the rebuild at a JSON file instead of a real store, so
# this needs no Supabase, no Worker, no credentials and no network. Pointing it
# at a path that does not exist is literally the dropped-store case.
#
# Run from the repo root, after `pnpm run build` (`pnpm check` does both).
set -euo pipefail

vault="$(mktemp -d)"
scratch="$(mktemp -u)"
cleanup() { rm -rf "$vault" "$scratch"; }
trap cleanup EXIT

# The scan is gitignore-respecting by construction, so it needs a real repo.
git -C "$vault" init -q -b main
mkdir -p "$vault/MEMORY/sessions"

printf -- '---\nname: pattern_one\ndescription: fixture\ntype: pattern\n---\n\nFirst.\n' \
  > "$vault/MEMORY/pattern_one.md"
printf -- '---\nname: decision_two\ndescription: fixture\ntype: decision\n---\n\nSecond.\n' \
  > "$vault/MEMORY/decision_two.md"
# Nested and non-memory. Must be seen by the scan and declined by the
# classifier — not missed because the scan is shallow, which is the gap
# section D exists to close.
printf -- '---\nname: a_session\ndescription: fixture\ntype: Session\n---\n\nNot memory.\n' \
  > "$vault/MEMORY/sessions/a_session.md"
# A hyphenated frontmatter name that disagrees with its filename. 12 of the
# example vault's 40 memory pages look like this, and keying rows on `name`
# rather than the filename stem made every one of them churn.
printf -- '---\nname: pattern-hyphenated\ndescription: fixture\ntype: pattern\n---\n\nThird.\n' \
  > "$vault/MEMORY/pattern_hyphenated.md"

# A reconciler marker naming every key the rebuild will create. Without it,
# absence-deletion is disabled entirely and pass 2 cannot distinguish "matched
# correctly" from "could not have deleted anything anyway" — which is exactly
# how the churn bug stayed invisible the first time.
mkdir -p "$vault/.claude/mcp-memory"
cat > "$vault/.claude/mcp-memory/context-reconcile-state.json" <<'JSON'
{
  "lastUpdatedAt": null,
  "lastDeletedAt": null,
  "reconciledKeys": [
    "pattern_one",
    "decision_two",
    "pattern_hyphenated",
    "pattern-hyphenated"
  ],
  "conflicts": []
}
JSON

echo "== pass 1: store dropped =="
CAIRN_VAULT_PATH="$vault" node dist/reindex.js --scratch "$scratch"

rows="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).length)" "$scratch")"
if [ "$rows" != "3" ]; then
  echo "FAIL: expected 3 rows rebuilt from a dropped store, got $rows" >&2
  exit 1
fi
echo "   rows rebuilt: $rows"

echo "== pass 2: must be a true no-op =="
out="$(CAIRN_VAULT_PATH="$vault" node dist/reindex.js --scratch "$scratch")"
echo "$out"
# Asserting on "0 deleted" alone is not enough: the churn bug this guards
# against deleted and recreated every hyphenated row while leaving the count
# unchanged, so the upserted and unchanged figures are the load-bearing ones.
case "$out" in
  *"0 upserted, 3 unchanged, 0 deleted"*) ;;
  *) echo "FAIL: second pass was not a no-op" >&2; exit 1 ;;
esac

echo "== pass 3: drop again, rebuild must match =="
rm -f "$scratch"
CAIRN_VAULT_PATH="$vault" node dist/reindex.js --scratch "$scratch" >/dev/null
rows2="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).length)" "$scratch")"
if [ "$rows2" != "$rows" ]; then
  echo "FAIL: rebuild after a second drop gave $rows2 rows, expected $rows" >&2
  exit 1
fi

echo "PASS: drop, rebuild, no loss — and the second pass is a true no-op"
