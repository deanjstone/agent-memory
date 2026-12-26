# agent-memory hooks

Harness hooks that keep a Markdown notes vault in step with the memory server and with git: 13 hooks from the config repo, with their bats tests.

| Hook | Role |
|---|---|
| `hooks/kb-sync.sh` | Publishes local vault commits and pulls in other machines' work on `kb-sync.timer`, outside the session hook budget |
| `hooks/kb-staleness.sh` | Warns at SessionStart when a vault has stopped publishing |
| `hooks/kb-absorb-lib.sh` | Shared "absorb synced files before fast-forwarding" logic |
| `hooks/kb-commit-lib.sh` | Shared drift-commit filters and vault-commit function |
| `hooks/kb-auto-commit.sh` | Commits session drift at SessionEnd |
| `hooks/kb-auto-pull.sh` | Pulls and fast-forwards the vault |
| `hooks/mcp-memory-launch.sh` | Launches the memory-mcp stdio server |
| `hooks/mcp-memory-staleness.sh` | Checks the memory-mcp deployment for staleness |
| `hooks/memory-consolidation-derive.sh` | Derives consolidation findings |
| `hooks/memory-consolidation-digest.sh` | Prepares a consolidation digest |
| `hooks/memory-reconcile.sh` | Nudges the reconciler systemd unit |
| `hooks/x-mcp-launch.sh` | Launches x-mcp on the deploy host |
| `hooks/x-mcp-ssh-launch.sh` | Launches x-mcp over ssh |

## Configuration

- `hooks/kb-sync.sh`: the vault list is `KB_SYNC_VAULTS` (colon-separated), default `$HOME/vault-a:$HOME/vault-b`.
- `hooks/mcp-memory-staleness.sh`: repo is `MEMORY_MCP_REPO`, default `deanjstone/agent-memory`.
- `hooks/x-mcp-launch.sh`: a session opts in with `ARGUS_X_MCP=1` or the host flag file only.
- `hooks/x-mcp-ssh-launch.sh`: the ssh host is `X_MCP_SSH_HOST`, default `remote-host`.

Session opt-in for x-mcp and the orchestrator-workspace and session-directory forwarding paths are removed. Comments state the reason for each rule without device names, dated incident history or issue numbers.

## Tests

`bats tests` from this directory runs the hooks' tests with no extra setup. `tests/consolidation_*.bats` and `tests/x_mcp_register.bats` are not carried: they test scripts outside this slice. `tests/test_helper.bash` and `scripts/config-root.sh` are reduced copies carrying only the helpers these tests use.
