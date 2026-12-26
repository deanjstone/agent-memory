#!/usr/bin/env bash
# Launched by Claude Code as the stdio transport for the read-only X MCP server.
# Sources credentials from ~/.argus/x-mcp/.env and runs the compiled server.
# Run the x-mcp deploy script from a checkout of the x-mcp repo to populate the.env and install dist.

# Opt-in only. The server is a ~130 MB node process per Claude session, so it starts only
# when the session opts in, by either of:
# ARGUS_X_MCP=1 claude... one session (a remote launch forwards it over ssh)
# touch ~/.argus/x-mcp/enabled every session on this host, until removed
# Otherwise this exits 0 before node is touched; the `x` server then shows as
# disconnected in /mcp, which is the intended state.
#
# The WSL2 `x` server reaches this script through ssh, which carries no environment, so the
# registered command forwards ARGUS_X_MCP as part of the remote command (x-mcp-ssh-launch.sh).
ENABLED_FLAG="${HOME}/.argus/x-mcp/enabled"
if [[ "${ARGUS_X_MCP:-}" != "1" && ! -e "$ENABLED_FLAG" ]]; then
  echo "[x-mcp-launch] not started: set ARGUS_X_MCP=1 for this session, or touch ${ENABLED_FLAG}." >&2
  exit 0
fi

ENV_FILE="${HOME}/.argus/x-mcp/.env"
DIST="${HOME}/.argus/x-mcp/dist/mcp.js"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "[x-mcp-launch] ERROR: ${ENV_FILE} not found. Run the x-mcp deploy script." >&2
  exit 1
fi

if [[ ! -f "$DIST" ]]; then
  echo "[x-mcp-launch] ERROR: ${DIST} not found. Run the x-mcp deploy script." >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

# Prefer the stable fnm alias path (never a version-pinned node-versions/ path),
# fall back to whatever is on PATH for interactive/other-host invocations.
NODE_BIN="${HOME}/.local/share/fnm/aliases/default/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "[x-mcp-launch] ERROR: no node binary found (checked ${HOME}/.local/share/fnm/aliases/default/bin/node and PATH)." >&2
  exit 1
fi

exec "$NODE_BIN" "$DIST"
