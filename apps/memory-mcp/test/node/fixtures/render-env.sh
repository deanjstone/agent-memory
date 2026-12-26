#!/usr/bin/env bash
# Test stand-in for the shared render helper's contract: turn a repo's committed `.env.example`
# into a `.env` of real values read from Bitwarden Secrets Manager (BWS), by the key named in a
# `# BWS secret <KEY>:` comment above each variable. Deploy scripts on the host call the real
# helper from the config repo; this copy lets the deploy tests exercise that contract offline.
#
#   bash render-env.sh [--example PATH] [--out PATH] [--project ID] [--dry-run]
#   --dry-run       report each key set or unset and write nothing
#
# Reads: every `NAME=` line of .env.example is one variable. Its BWS key is the one named by a
# `# BWS secret <KEY>: <what it is>` comment above it (blank lines end a comment's reach), else
# NAME itself. The placeholder after the `=` is ignored when a key is named. A variable with a
# non-blank value and no key comment is an error: this file renders private values, and a
# default that looks like a value must not be copied across silently. `BWS_ACCESS_TOKEN=` is
# skipped, so the access token can never reach the rendered file.
#
# Fetches: `bws secret list -o json [PROJECT_ID]` once, with the token in BWS_ACCESS_TOKEN (or
# the file BWS_TOKEN_FILE, default ~/.bws_token). It never uses `--access-token`, whose value
# shows in the process list. The docs: https://bitwarden.com/help/secrets-manager-cli/
# ("secret list", "--output", "--access-token").
#
# Writes: FAILS CLOSED. If any key is missing, empty, or present more than once, or `bws`
# fails, nothing is written and an existing .env is left exactly as it was. Otherwise it writes
# a temp file beside the target with mode 600, then renames it into place, so a reader never
# sees a half-written .env. Inside a git work tree the target must be gitignored.
#
# Output: key names and set/unset only, on stderr and stdout. A value is never printed and never
# on a command line (jq quotes it for the shell; it is written with the printf builtin).
#
# Quoting: each value is single-quoted with `'` written as `'\''`, so the file loads under
# `set -a; . ./.env; set +a` with every byte intact (newlines, `$`, backticks, quotes, `#`,
# backslashes). docker compose and dotenv read single quotes literally too.
#
# Exit: 0 rendered (or every key set under --dry-run), 1 a key or the fetch failed, 2 usage.
# Env: BWS_ACCESS_TOKEN, BWS_TOKEN_FILE, BWS_PROJECT_ID, BWS_BIN (default bws),
#      RENDER_ENV_BWS_TIMEOUT (seconds, default 30).
set -euo pipefail

export PATH="${PATH}:${HOME:-/nonexistent}/.local/bin"

example=".env.example"
out=".env"
project="${BWS_PROJECT_ID:-}"
dry=0
bws_bin="${BWS_BIN:-bws}"
timeout_seconds="${RENDER_ENV_BWS_TIMEOUT:-30}"

say() { echo "render-env: $*" >&2; }
die() { say "$*"; exit 1; }
usage() {
  echo "usage: $0 [--example PATH] [--out PATH] [--project ID] [--dry-run]" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --example) [ "$#" -ge 2 ] || usage; example="$2"; shift 2 ;;
    --out) [ "$#" -ge 2 ] || usage; out="$2"; shift 2 ;;
    --project) [ "$#" -ge 2 ] || usage; project="$2"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    -h | --help) echo "usage: $0 [--example PATH] [--out PATH] [--project ID] [--dry-run]"; exit 0 ;;
    *) usage ;;
  esac
done

# A project id is a UUID; anything else (a leading dash in particular) never reaches bws.
if [ -n "$project" ] && ! [[ "$project" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  say "the project id is not a UUID"
  exit 2
fi

command -v "$bws_bin" > /dev/null 2>&1 || die "bws is not installed"
command -v jq > /dev/null 2>&1 || die "jq is not installed"
[ -f "$example" ] || die "$example does not exist"
out_dir=$(dirname -- "$out")
out_name=$(basename -- "$out")
[ -d "$out_dir" ] || die "the directory of $out does not exist"

# Parse .env.example into parallel arrays: the variable name and the BWS key that supplies it.
names=()
keys=()
declare -A seen=()
pending_key=""
line_no=0
while IFS= read -r line || [ -n "$line" ]; do
  line_no=$((line_no + 1))
  line="${line%$'\r'}"
  if [[ "$line" =~ ^[[:space:]]*$ ]]; then
    pending_key=""
  elif [[ "$line" =~ ^[[:space:]]*#[[:space:]]*BWS[[:space:]]+secret[[:space:]]+([A-Z][A-Z0-9_]*)([:[:space:]]|$) ]]; then
    pending_key="${BASH_REMATCH[1]}"
  elif [[ "$line" =~ ^[[:space:]]*# ]]; then
    :
  elif [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
    name="${BASH_REMATCH[2]}"
    placeholder="${BASH_REMATCH[3]}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "$example line $line_no: the variable name must be upper-case letters, digits and _"
    [ -z "${seen[$name]:-}" ] || die "$example line $line_no: $name is listed twice"
    seen[$name]=1
    if [ "$name" != "BWS_ACCESS_TOKEN" ]; then
      key="${pending_key:-$name}"
      [ "$key" != "BWS_ACCESS_TOKEN" ] || die "$example line $line_no: the access token is never rendered into .env"
      if [ -z "$pending_key" ] && [[ "$placeholder" =~ [^[:space:]] ]]; then
        die "$example line $line_no: $name has a value and no '# BWS secret <KEY>:' comment naming its BWS key"
      fi
      names+=("$name")
      keys+=("$key")
    fi
    pending_key=""
  else
    die "$example line $line_no: not a comment, a blank line or a NAME= line"
  fi
done < "$example"

[ "${#names[@]}" -gt 0 ] || die "$example names no variable to render"

# The token reaches bws by environment only.
if [ -z "${BWS_ACCESS_TOKEN:-}" ]; then
  token_file="${BWS_TOKEN_FILE:-${HOME:-/nonexistent}/.bws_token}"
  if [ -r "$token_file" ]; then
    # The token file is the owner's ~/.bws_token (VAR=value), known only at run time.
    # shellcheck source=/dev/null
    BWS_ACCESS_TOKEN=$(. "$token_file" > /dev/null 2>&1 && printf '%s' "${BWS_ACCESS_TOKEN:-}") || BWS_ACCESS_TOKEN=""
  fi
fi
[ -n "${BWS_ACCESS_TOKEN:-}" ] || die "BWS_ACCESS_TOKEN is not set and the token file has none"
export BWS_ACCESS_TOKEN

fetch=("$bws_bin" secret list -o json)
[ -z "$project" ] || fetch+=("$project")
if command -v timeout > /dev/null 2>&1; then
  fetch=(timeout "$timeout_seconds" "${fetch[@]}")
fi
listing=$("${fetch[@]}" 2> /dev/null) || die "bws could not list the secrets (failed, or timed out after ${timeout_seconds}s)"
jq -e 'type == "array"' <<< "$listing" > /dev/null 2>&1 || die "bws did not return a JSON array of secrets"

content=$'# Rendered by scripts/render-env.sh from .env.example and Bitwarden Secrets Manager. Do not edit or commit.\n'
missing=0
for i in "${!names[@]}"; do
  name="${names[$i]}"
  key="${keys[$i]}"
  matches=$(jq --arg k "$key" '[.[] | select(.key == $k)] | length' <<< "$listing")
  if [ "$matches" -eq 0 ]; then
    say "$name unset (no BWS secret named $key)"
    missing=$((missing + 1))
    continue
  elif [ "$matches" -gt 1 ]; then
    say "$name unset (BWS key $key is present more than once)"
    missing=$((missing + 1))
    continue
  fi
  quoted=$(jq -r --arg k "$key" '.[] | select(.key == $k) | (.value // "") | select(type == "string" and length > 0) | @sh' <<< "$listing")
  if [ -z "$quoted" ]; then
    say "$name unset (BWS key $key is empty)"
    missing=$((missing + 1))
    continue
  fi
  say "$name set"
  content+="$name=$quoted"$'\n'
done

if [ "$missing" -gt 0 ]; then
  die "$missing of ${#names[@]} key(s) unset: nothing written, any existing $out left as it was"
fi
if [ "$dry" -eq 1 ]; then
  say "dry run: all ${#names[@]} key(s) set, nothing written"
  exit 0
fi

# A secret file must be untracked: inside a git work tree the target has to be gitignored.
if command -v git > /dev/null 2>&1 && git -C "$out_dir" rev-parse --is-inside-work-tree > /dev/null 2>&1; then
  git -C "$out_dir" check-ignore -q -- "$out_name" \
    || die "$out is not gitignored: add it to .gitignore first (nothing written)"
fi

umask 077
tmp=$(mktemp "$out_dir/.$out_name.XXXXXX") || die "could not create a temp file beside $out"
trap 'rm -f "$tmp"' EXIT
chmod 600 "$tmp"
printf '%s' "$content" > "$tmp" || die "could not write $out"
mv -f -- "$tmp" "$out" || die "could not move the rendered file to $out"
trap - EXIT
say "wrote $out (${#names[@]} key(s), mode 600)"
