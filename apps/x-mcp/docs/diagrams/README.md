# Diagrams

Self-contained HTML/SVG diagrams of x-mcp, drawn in a shared house style (the [diagram-design](https://github.com/cathrynlavery/diagram-design) Claude Code plugin, v2.6.119 lane grid and colours). Open an `.html` file in a browser. They use the system font stack, make no network request and follow the light or dark theme.

Each step node is a `<g id="step-<flow>-<step>">`, the deep-link contract of the ops hub Diagrams page (the hub links `#/diagrams/<repo>/<path>#<step-id>`, and the page highlights the targeted step with `:target`). Anything inferred is marked `[speculation]`. The diagrams name services, roles and ports and leave out addresses, hostnames, ids and secrets.

| Diagram | Flow | Step ids | Sources |
|---|---|---|---|
| [`architecture.html`](architecture.html) | `architecture` | `agents` `x` `ssh` `server` `browser` `session` `ingest` `publish` `distil` `memory` `vault` | `README.md` (tools, where it runs, using it from another machine, ingest, daily pull, distil), `src/mcp.ts`, `src/tools.ts`, `src/save-post.ts` |
| [`ingest.html`](ingest.html) | `ingest` | `reauth` `read` `skip` `fetch` `publish` `check` `push` `distil` `remember` | `README.md` (ingest into the cairn vault, daily pull, distil into reference memories), `src/ingest/`, `src/daily/`, `src/distil/` |
| [`build-deploy.html`](build-deploy.html) | `deploy` | `push` `check` `flag` `approve` `ff` `deps` `guard` `runtime` `needed` `test` `release` `released` | `README.md` (running it, daily pull), `.github/workflows/ci.yml`, `deploy.yml`, `deploy.sh`, `scripts/require-deploy-checkout.sh`. The `needed`, `test`, `release` and `released` nodes show that a promotion cuts no version: the Release workflow was removed. |

Step ids are unique within a file, not across files; a link names the file and the id.

## Not drawn

- Importing a session and re-authenticating (cookie import, the blocked email-OTP route): the README and `AGENTS.md` cover them.

## Redrawing

The diagrams are hand-checked against their sources, not generated from them. After a source changes, redraw and rerun the plugin's `self_check.py` (in the skill directory) on each file.
