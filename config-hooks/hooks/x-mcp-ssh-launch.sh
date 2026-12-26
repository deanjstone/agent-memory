#!/usr/bin/env bash
# Launch the X MCP on a remote host over ssh from WSL2, forwarding ARGUS_X_MCP.
# Antigravity's mcp_config.json passes args verbatim, so this wrapper does the forwarding.
# The host is ${X_MCP_SSH_HOST}, default remote-host (an ssh alias).
set -euo pipefail

printf -v q_opt '%q' "${ARGUS_X_MCP:-}"

exec ssh -T -o BatchMode=yes -o ServerAliveInterval=30 "${X_MCP_SSH_HOST:-remote-host}" \
  "ARGUS_X_MCP=${q_opt} bash ~/.argus/hooks/x-mcp-launch.sh"
