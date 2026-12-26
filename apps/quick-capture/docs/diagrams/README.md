# Diagrams

Diagrams for quick-capture: the PWA and Express API on the homelab, one capture from tap to note, and how a change reaches production. Open the `.html` file in a browser. Each is self-contained static HTML/SVG in the house style of argus-config/1432 (argus-config#1432): system fonts, no network request, theme-aware (host CSS variables, with a `prefers-color-scheme` dark fallback), and 360 px wide so a phone needs no sideways scroll. They are drawn from the repo's own code, README and docs, and checked with the diagram-design plugin's `self_check.py` (`OK`) and `verify-geometry.py` (`0 finding(s)`).

Every step node is `<g id="step-<flow>-<step>">`, the deep-link contract of ops-hub/13 (ops-hub#13); the targeted step is highlighted with `:target`. The flow slug starts with the repo name, so a step id is unique across repos.

| Diagram | Type | Step ids | Sources |
|---|---|---|---|
| [`architecture.html`](architecture.html) | Architecture | `step-quick-capture-arch-`: `pwa` `phone` `server` `inbox` `supabase` `triage` | `README.md`, `server/src/routes/capture.ts`, `deploy.sh` |
| [`capture-flow.html`](capture-flow.html) | Sequence | `step-quick-capture-flow-`: `open` `submit` `post` `validate` `seq` `write` `events` `reply` `triage` | `server/src/routes/capture.ts`, `README.md` (schema, inboxes) |
| [`build-deploy.html`](build-deploy.html) | Pipeline | `step-quick-capture-deploy-`: `push` `test` `ff` `approve` `deploy-job` `release-test` `rsync` `release` `unit` | `README.md` (Deploy, Releases), `docs/deploy-branch.md`, `.github/workflows/` |

## Not drawn

- Private values: ids, hostnames and addresses are never drawn. Services and roles are named, not located (public-safe, argus-config/1433 (argus-config#1433)).
- Nothing is marked `[speculation]`: every step is read from the server route, `deploy.sh` and the workflows.

## Redrawing

The diagrams are hand-checked against their sources, not generated from them. After the sources change, redraw in the same style and rerun the plugin's `self_check.py` (in the skill directory) and `verify-geometry.py` (in the plugin's `scripts/`).
