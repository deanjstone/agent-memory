#!/usr/bin/env bash
# Refuse to run anywhere but the configured deploy host.
#
# x-mcp deploys only to the host named by X_MCP_DEPLOY_HOST: its X session, its
# Chromium and its daily ingest live there, and a second copy elsewhere would be
# a second copy of the session. Other machines reach the same server over stdio
# on SSH, so they install nothing. If X_MCP_DEPLOY_HOST is unset, the script
# refuses: there is deliberately no "any host" fallback.
set -euo pipefail

host="$(hostname 2> /dev/null || true)"
short="${host%%.*}"
expected="${X_MCP_DEPLOY_HOST:-}"

if [[ -z "$expected" || "$short" != "$expected" ]]; then
  echo "Refusing to run: x-mcp deploys only on its configured deploy host (this host is '${host:-unknown}')." >&2
  if [[ -z "$expected" ]]; then
    echo "Set X_MCP_DEPLOY_HOST to the deploy host's short name before running deploy.sh." >&2
  else
    echo "To deploy, run this script on ${expected} from a checkout at origin/deploy." >&2
  fi
  exit 1
fi
