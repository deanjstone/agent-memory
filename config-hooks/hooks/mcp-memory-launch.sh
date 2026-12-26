#!/usr/bin/env bash
# Launched by Claude Code as the stdio transport for the claude-memory MCP server.
# Sources credentials from ~/.argus/argus-context-mcp-server/.env and runs the compiled server.
# Run `bash deploy.sh` from a checkout of deanjstone/agent-memory at origin/deploy (~/repos/memory-mcp) to populate the.env and install dist.
#
# Also invoked from Windows via `wsl.exe bash <this script>`, which provides no
# interactive PATH — hence the explicit node resolution below rather than bare `node`.

ENV_FILE="${HOME}/.argus/argus-context-mcp-server/.env"
DIST="${HOME}/.argus/argus-context-mcp-server/dist/index.js"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "[mcp-memory-launch] ERROR: ${ENV_FILE} not found. Run: bash ~/repos/memory-mcp/deploy.sh" >&2
  exit 1
fi

if [[ ! -f "$DIST" ]]; then
  echo "[mcp-memory-launch] ERROR: ${DIST} not found. Run: bash ~/repos/memory-mcp/deploy.sh" >&2
  exit 1
fi

# Prefer the stable fnm alias path (never a version-pinned node-versions/ path),
# fall back to whatever is on PATH for interactive/other-host invocations.
NODE_BIN="${HOME}/.local/share/fnm/aliases/default/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "[mcp-memory-launch] ERROR: no node binary found (checked ${HOME}/.local/share/fnm/aliases/default/bin/node and PATH)." >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

exec "$NODE_BIN" "$DIST"
