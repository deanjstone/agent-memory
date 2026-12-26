#!/usr/bin/env bash
# Test stand-in for argus-config's hooks/kb-absorb-lib.sh (argus#447), run the
# way the reconciler's reveal runs it: `kb-absorb-lib.sh absorb <vault> [ref]`.
# That file is the one real definition and has its own suite (argus-config
# tests/kb_absorb_lib.bats: CRLF, non-ASCII, deletions). This repo's CI cannot
# see it, so these suites exercise the reveal's use of the contract instead:
# stage the incoming paths already equal to <ref>, leave the rest alone.
[ "${1:-}" = "absorb" ] && [ -n "${2:-}" ] || { echo "usage: $0 absorb <vault> [ref]" >&2; exit 2; }
dir="$2"; ref="${3:-origin/main}"
while IFS= read -r -d '' rel; do
  [ -f "$dir/$rel" ] || continue
  upstream="$(git -C "$dir" rev-parse -q --verify "$ref:$rel" 2>/dev/null)" || continue
  [ "$(git -C "$dir" hash-object -- "$rel")" = "$upstream" ] && git -C "$dir" add -- "$rel"
done < <(git -C "$dir" diff --name-only -z HEAD "$ref")
exit 0
