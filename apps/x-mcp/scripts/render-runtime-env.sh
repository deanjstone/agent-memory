#!/usr/bin/env bash
# Write the runtime .env for x-mcp from Bitwarden Secrets Manager (BWS), x-mcp#10: the secrets
# standard, argus-config docs/instructions/secrets.md.
#
#   bash scripts/render-runtime-env.sh <runtime dir>      # deploy.sh passes ~/.argus/x-mcp
#
# <runtime dir>/.env (mode 600) is AUTH_DIR (a path, not a secret) followed by every variable of
# this repo's .env.example, rendered by argus-config's render-env.sh from the project the host's
# machine account reads (the token is BWS_ACCESS_TOKEN or ~/.bws_token; BWS_PROJECT_ID picks the
# project when the account reads more than one). It fails closed: a key that is missing or empty
# stops the render, and an existing .env is left exactly as it was. Never prints a value.
#
# Env: RENDER_ENV   path to render-env.sh (default: the config repo's deploy copy on the host,
#                   ~/repos/config, else ~/repos/argus-config under its old name)
set -euo pipefail

die() { echo "render-runtime-env: $*" >&2; exit 1; }

[ "$#" -eq 1 ] || die "usage: $0 <runtime dir>"
runtime_dir="$1"
[ -d "$runtime_dir" ] || die "the runtime directory $runtime_dir does not exist"

src_dir="$(builtin cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
example="${src_dir}/.env.example"
helper="${RENDER_ENV:-${HOME}/repos/config/scripts/render-env.sh}"
[ -n "${RENDER_ENV:-}" ] || [ -f "$helper" ] || helper="${HOME}/repos/argus-config/scripts/render-env.sh"
[ -f "$example" ] || die "$example does not exist"
[ -f "$helper" ] || die "render-env.sh is not at ${helper}: set RENDER_ENV, or update ~/repos/config (or ~/repos/argus-config under its old name; it is promoted from its deploy branch)"

umask 077
rendered="$(mktemp "${runtime_dir}/.env.bws.XXXXXX")"
final="$(mktemp "${runtime_dir}/.env.new.XXXXXX")"
trap 'rm -f "$rendered" "$final"' EXIT

bash "$helper" --example "$example" --out "$rendered" >&2

{
  printf 'AUTH_DIR=%s\n' "${runtime_dir}/auth"
  cat "$rendered"
} > "$final"
chmod 600 "$final"
mv -f -- "$final" "${runtime_dir}/.env"
echo "render-runtime-env: wrote ${runtime_dir}/.env (mode 600)" >&2
