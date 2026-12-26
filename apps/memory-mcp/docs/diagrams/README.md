# Diagrams

Self-contained HTML/SVG diagrams of memory-mcp, drawn in the house style of argus-config's `docs/diagrams/` (the [diagram-design](https://github.com/cathrynlavery/diagram-design) Claude Code plugin, v2.6.119, same lane grid and colours as homelab's). Open an `.html` file in a browser. They use the system font stack, make no network request and follow the light or dark theme.

Each step node is a `<g id="step-<flow>-<step>">`, the deep-link contract of the ops hub Diagrams page (the hub links `#/diagrams/<repo>/<path>#<step-id>`, and the page highlights the targeted step with `:target`). Anything inferred is marked `[speculation]`. The diagrams name services, roles and ports and leave out addresses, hostnames, ids and secrets.

| Diagram | Flow | Step ids | Sources |
|---|---|---|---|
| [`architecture.html`](architecture.html) | `architecture` | `claude-code` `claude-ai` `readers` `stdio` `worker` `supabase` `d1` `vectorize` `ai` `reconcile` `vault` | `README.md` (tools, deploy, wiring, worker cutover, reconciler), `wrangler.jsonc` (bindings), `src/worker.ts`, `src/services/backendSelection.ts` |
| [`remember.html`](remember.html) | `remember` | `call` `mcp` `upsert` `embed` `read` `write` `commit` `reveal` `refuse` `heartbeat` | `README.md` (cairn disk mirror, store to files reconciler, systemd units), `src/worker.ts`, `src/services/contextReconciler.ts`, `src/services/vaultLock.ts` |
| [`build-deploy.html`](build-deploy.html) | `deploy` | `push` `check` `flag` `approve` `ff` `migrate` `worker` `publish` `timer` `installed` `needed` `test` `release` `released` | `README.md` (deploy, local stdio, worker cutover), `.github/workflows/ci.yml`, `deploy.yml`, `deploy.sh`. The `needed`, `test`, `release` and `released` nodes show that a promotion cuts no version: the Release workflow was removed (config/1979). |

Step ids are unique within a file, not across files; a link names the file and the id.

## Not drawn

- The OAuth 2.1 handshake and token rotation, the Windows wiring and the deprecated snapshot sync: the README sections cover them.
- The system-wide memory path (vault agent, hubs, consolidation): argus-config's `memory.html` draws it, and `remember.html` here draws this repo's part.

## Redrawing

The diagrams are hand-checked against their sources, not generated from them. After a source changes, redraw and rerun the plugin's `self_check.py` (in the skill directory) on each file.
