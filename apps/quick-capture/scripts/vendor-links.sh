#!/usr/bin/env bash
# Vendor the link-check items of the myargus links registry from the public
# deanjstone/frontend (its ADR-0004), at one tag:
#
#   bash scripts/vendor-links.sh <tag> [--mode report|block]     e.g. v3.44.1
#
# Writes scripts/{link-check.sh,link-check-config.mjs} and
# .github/workflows/link-check.yml. They are the `link-check` item of the frontend registry; this
# fetches their source files from the tag because `shadcn add` installs relative to one
# components.json, and these files belong to the repo root.
#
# It never fetches links.json or the generated builders (links.ts, links-core.ts): the public
# registry holds placeholder link data, so overwriting the real local data with it would break
# every URL. Keep links.json and the builders in place.
#
# The workflow keeps the registry's `vars.CI_RUNS_ON` runs-on (test-public-safe.bats pins it);
# its LINK_CHECK_MODE is set from --mode (default block: the repo holds at 0 findings).
# Re-run after a registry change, then commit the result. Never edit a vendored file.
set -euo pipefail

usage() {
  echo "usage: vendor-links.sh vX.Y.Z [--mode report|block]" >&2
  exit 2
}

tag="${1:-}"
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
shift
mode=block
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) [[ $# -ge 2 ]] || usage; mode="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[[ $mode == report || $mode == block ]] || usage

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
base="https://raw.githubusercontent.com/deanjstone/frontend/$tag/registry"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

fetch() { # <registry path> <local path>
  curl -fsS --max-time 30 "$base/$1" -o "$scratch/fetched"
  mkdir -p "$(dirname "$root/$2")"
  cp "$scratch/fetched" "$root/$2"
}

fetch links/link-check.sh scripts/link-check.sh
fetch links/link-check-config.mjs scripts/link-check-config.mjs
fetch links/link-check.yml .github/workflows/link-check.yml
chmod +x "$root/scripts/link-check.sh"

sed -i "s#LINK_CHECK_MODE: report#LINK_CHECK_MODE: $mode#" "$root/.github/workflows/link-check.yml"

echo "vendored the link check at $tag (link-check mode $mode); kept local links.json (revision $(jq -r .revision "$root/links.json"))"
