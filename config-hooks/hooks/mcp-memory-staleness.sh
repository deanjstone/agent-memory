#!/usr/bin/env bash
# Warns at SessionStart when the deployed memory MCP server is behind the
# latest published release.
#
# Backstop only — this NEVER pulls, installs, or restarts anything. Swapping the
# MCP server out from under a live session isn't safe to do automatically; the
# systemd timer (memory-mcp-fetch-install.timer, daily 07:00) owns updating.
#
# Contract mirrors carryover-signal.sh: must never fail session start. Missing
# gh, unauthenticated, offline, slow network, no marker file — every one of
# those degrades to silence rather than an error. Prints nothing when current.
#
# Selects the release by TAG PREFIX, not `gh release view`. The repo's Latest
# release is the semantic-release v* tag, which carries no tarball —
# `gh release view` returns it and is always wrong here. The stdio tarball ships
# as memory-mcp-<sha>. The same mistake, made while this lived in the argus
# monorepo, silently froze the deployed server for weeks,
# which is the outage this hook exists to make visible.

set -uo pipefail

REPO="${MEMORY_MCP_REPO:-deanjstone/agent-memory}"
TAG_PREFIX="memory-mcp-"
MARKER="${HOME}/.argus/argus-context-mcp-server/.deployed-version"

deployed="$(cat "$MARKER" 2>/dev/null || echo "")"
# No marker means nothing has ever been installed here — that's a provisioning
# question, not staleness, and not this hook's job to nag about.
[ -n "$deployed" ] || exit 0

command -v gh >/dev/null 2>&1 || exit 0

latest="$(timeout 5s gh release list --repo "$REPO" --limit 100 --json tagName \
  --jq "[.[] | select(.tagName | startswith(\"${TAG_PREFIX}\"))] | .[0].tagName // empty" \
  2>/dev/null || echo "")"
[ -n "$latest" ] || exit 0

if [ "$latest" != "$deployed" ]; then
  echo "memory MCP server is stale: deployed ${deployed}, latest ${latest}. The fetch-install timer runs daily at 07:00 — to update now: systemctl --user start memory-mcp-fetch-install.service (then restart Claude Code)."
fi

exit 0
