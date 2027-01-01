#!/usr/bin/env bash
# Deploy memory-mcp's stdio server to ~/.argus/argus-context-mcp-server/.
#
# Three modes, one script — originally from deanjstone/mcp-memory#53/#56, then
# part of deanjstone/argus-context (packages/mcp-server), then apps/mcp-server and
# apps/memory-mcp in deanjstone/argus, now the root of deanjstone/agent-memory
# (argus/1071, map argus-config/1134):
#   build-publish   Build dist/, package it with the raw runtime scripts, and
#                    publish it as a GitHub Release `memory-mcp-<short sha>` of this
#                    repo, targeted at the commit it was built from. Runs in CI on
#                    the push to `deploy` (the owner's promotion), never on a push
#                    to main — see .github/workflows/deploy.yml. A release that
#                    already exists for this commit is left alone, so a redeploy of
#                    the same commit is a no-op.
#   fetch-install   Pull the newest GitHub Release the deploy branch contains
#   [--force]        (argus-config#519, #600; if newer than what's installed),
#   [<release-tag>]  render .env from Bitwarden Secrets Manager (the shared helper,
#                    by key name, from .env.example), and install runtime deps. A named tag must be
#                    that release, or it is refused; with no deploy branch it
#                    installs nothing.
#                    Runs on WSL2, the laptop and homelab via a systemd --user timer — see
#                    systemd/<env>/memory-mcp-fetch-install.{service,timer}.
#                    --force reinstalls even when already at the latest
#                    release, so a Secrets Manager change (the Worker cutover
#                    switch below) takes effect now rather than at the next
#                    release.
#   install-units   Link this package's systemd --user units for one machine
#   <wsl2|homelab|laptop>  (systemd/<env>/) into ~/.config/systemd/user, reload the
#                    manager, and enable each timer. The units moved here from
#                    argus-config (argus-config#338 decision 2); argus-config
#                    still verifies the timers fire. The env is passed in, never
#                    detected, for the same reason as ARGUS_ENV_DOMAIN. Runs only
#                    from a checkout that is exactly origin/deploy: symlinks and
#                    install scripts only ever run from `deploy`. A link that
#                    still points into the argus checkout is repointed here.
#
# RUNTIME_DIR keeps its argus-context-era name — no live runtime path
# migration needed, only the release source repo changed.
#
# fetch-install requires BWS_ACCESS_TOKEN in the environment — see
# ~/.bws_token (originally deanjstone/mcp-memory#54, #59). That file is a dotenv
# file: load it (`set -a; source ~/.bws_token; set +a`), never pass its contents
# as the token value. Secrets are fetched BEFORE the release is extracted, so a
# credential failure cannot leave new code running against an old .env (argus#383).
#
# The values come from Secrets Manager by key name, never by a pinned secret id (memory-mcp/16, the
# secrets standard of argus-config/1414): MEMORY_MCP_SUPABASE_URL and
# MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY in the project `personal-machine-secrets`, rendered by
# ~/repos/argus-config/scripts/render-env.sh (the argus-config deploy copy) from this repo's
# .env.example. Set BWS_PROJECT_ID to name the project when the machine account reads several.
#
# The Worker cutover switch (argus#704): when the Secrets Manager secret keyed
# MEMORY_MCP_WORKER_TOKEN exists and is non-blank, .env also gets
# MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN, which move the stdio server and the
# runtime scripts from Supabase to the Worker (both or neither — see
# src/services/backendSelection.ts). No secret, or a blank one, writes the .env
# exactly as before. Rollback: blank or delete the secret, then fetch-install
# --force on each machine.
set -euo pipefail

MODE="${1:-}"
REPO="deanjstone/agent-memory"
# Release tags for the stdio runtime are prefixed so they can be told apart from this
# repo's semantic-release version tags (v1.2.3), which land in the same Releases list.
RELEASE_TAG_PREFIX="memory-mcp-"
RUNTIME_DIR="${HOME}/.argus/argus-context-mcp-server"
WORKER_TOKEN_SECRET_KEY="MEMORY_MCP_WORKER_TOKEN"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

step()  { echo; echo "▶ $*"; }
ok()    { echo "  ✓ $*"; }
warn()  { echo "  ⚠  $*"; }
fail()  { echo; echo "✗ $*" >&2; exit 1; }

usage() {
  echo "Usage: $0 <build-publish|fetch-install [--force] [<release-tag>]|install-units <wsl2|homelab|laptop>>" >&2
  exit 1
}

build_publish() {
  command -v gh &>/dev/null || fail "gh CLI not found"
  command -v pnpm &>/dev/null || fail "pnpm not found"

  local sha full_sha tag
  full_sha="$(git -C "$SRC_DIR" rev-parse HEAD)"
  sha="$(git -C "$SRC_DIR" rev-parse --short HEAD)"
  # Tag is prefixed, not a bare SHA: the Releases list also holds the semantic-release
  # versions cut on promotion (v1.0.0, …), and a bare-SHA tag is indistinguishable from
  # those to any "latest release" query. See fetch_install's selector.
  tag="${RELEASE_TAG_PREFIX}${sha}"

  # A redeploy of the same commit (the deploy workflow re-run or dispatched) finds its
  # release already there. Rebuilding would only fail on `gh release create`.
  if gh release view "$tag" --repo "$REPO" &>/dev/null; then
    ok "release ${tag} already published — nothing to do"
    return 0
  fi

  step "[1/3] Building"
  cd "$SRC_DIR"
  pnpm run build
  ok "dist/ built"

  step "[2/3] Packaging release tarball"
  local tarball
  tarball="$(mktemp -u /tmp/argus-context-mcp-server-dist-XXXXXX.tar.gz)"
  trap 'rm -f "$tarball"' RETURN
  # dist/ plus any raw runtime scripts that aren't compiled from TypeScript
  # (the .mjs hooks, and first-prompt-pins.json, which the first-prompt hook
  # reads next to itself, memory-mcp#116) — the fetch-install side
  # extracts this directly onto RUNTIME_DIR, so everything it needs must ship
  # here rather than being read from a local source checkout.
  tar -czf "$tarball" -C "$SRC_DIR" \
    --exclude='*.map' \
    dist \
    $(cd "$SRC_DIR" && ls scripts/*.mjs 2>/dev/null) \
    scripts/first-prompt-pins.json
  ok "packaged ${tarball}"

  # --target pins the tag to the commit the tarball was built from. Without it
  # `gh release create` tags the default branch's tip at publish time, which is not
  # the promoted commit once main has moved on.
  step "[3/3] Publishing GitHub Release ${tag}"
  gh release create "$tag" "$tarball" \
    --repo "$REPO" \
    --title "memory-mcp ${sha}" \
    --notes "Automated build from ${full_sha}" \
    --target "$full_sha"
  ok "release ${tag} published"
}

fetch_install() {
  local force=false requested="" arg
  for arg in "$@"; do
    case "$arg" in
      --force) force=true ;;
      "${RELEASE_TAG_PREFIX}"*) requested="$arg" ;;
      *) usage ;;
    esac
  done
  command -v jq&>/dev/null    || fail "jq not found"
  command -v gh &>/dev/null    || fail "gh CLI not found"
  command -v bws &>/dev/null   || fail "bws CLI not found"
  command -v rsync &>/dev/null || fail "rsync not found"
  command -v pnpm &>/dev/null  || fail "pnpm not found"
  # The hint matters: ~/.bws_token is a dotenv file (`BWS_ACCESS_TOKEN=0.…`),
  # because systemd loads it with EnvironmentFile= and brrr-notify sources it.
  # Passing its *contents* to bws — `BWS_ACCESS_TOKEN=$(cat ~/.bws_token)` — makes
  # the token "BWS_ACCESS_TOKEN=0.…", and bws 2.1.0 rejects that with the
  # thoroughly unhelpful `0: Is the wrong version`. That cost a diagnosis in
  # argus#383. Load it, do not read it.
  : "${BWS_ACCESS_TOKEN:?BWS_ACCESS_TOKEN not set — run: set -a; source ~/.bws_token; set +a}"

  local version_file="${RUNTIME_DIR}/.deployed-version"

  step "[1/6] Checking for a new release"
  local latest current releases deploy_sha tag tag_sha relation
  # Must select by tag prefix, not `gh release view` (which returns whatever is
  # newest across the entire monorepo). Since the argus-infra consolidation that
  # is nearly always a semantic-release tag — v2.9.1, @argus/notice-board-v1.7.1, and so
  # on — which carries no tarball asset, so this step reported "new release
  # available: <sha> → v2.9.1" and the download below then died on "no assets to
  # download". That failed on every timer tick from the consolidation until this
  # fix, silently freezing the deployed stdio server.
  #
  # Installing a release is the deploy (argus-config#507, #519), so it is held to
  # the deploy branch: only a release built from a commit that deploy contains is
  # eligible. A newer release that main has built but nobody has promoted waits.
  releases="$(gh release list --repo "$REPO" --limit 100 --json tagName \
    --jq ".[] | select(.tagName | startswith(\"${RELEASE_TAG_PREFIX}\")) | .tagName")"
  deploy_sha="$(gh api "repos/${REPO}/git/ref/heads/deploy" --jq .object.sha 2> /dev/null || true)"
  [[ -n "$deploy_sha" ]] \
    || fail "the ${REPO} deploy branch does not exist (or GitHub is unreachable) — promote first (the owner's Approve on the ops-hub card)"
  latest=""
  while IFS= read -r tag; do
    [[ -n "$tag" ]] || continue
    # The tag names the commit the release was built from. The commit the tag
    # points at is not it: `gh release create` tags the default branch's tip at
    # publish time.
    tag_sha="${tag#"${RELEASE_TAG_PREFIX}"}"
    relation="$(gh api "repos/${REPO}/compare/${tag_sha}...${deploy_sha}" --jq .status 2> /dev/null || true)"
    if [[ "$relation" == "identical" || "$relation" == "ahead" ]]; then
      latest="$tag"
      break
    fi
  done <<< "$releases"
  current="$(cat "$version_file" 2>/dev/null || echo "")"

  if [[ -z "$latest" ]]; then
    warn "no ${RELEASE_TAG_PREFIX}* release is contained in the deploy branch (${deploy_sha}) — nothing to install"
    return 0
  fi

  if [[ -n "$requested" && "$requested" != "$latest" ]]; then
    fail "${requested} is not the release on the deploy branch (${latest}) — refusing to install it"
  fi

  if [[ "$latest" == "$current" ]]; then
    if [[ "$force" != true ]]; then
      ok "already at latest release (${latest})"
      return 0
    fi
    ok "already at ${latest} — reinstalling (--force)"
  else
    ok "new release available: ${current:-<none>} → ${latest}"
  fi

  step "[2/6] Rendering the .env values from Bitwarden Secrets Manager"
  # Every value is read by key name: MEMORY_MCP_SUPABASE_URL and MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY
  # always, MEMORY_MCP_WORKER_TOKEN when it exists. The shared helper renders them from .env.example
  # (the token reaches bws by environment, never as an argument, where its value shows in the
  # process list) and fails closed: a key that is missing, empty or present twice writes nothing, naming the
  # key and no value. It runs here, before the release is extracted, so a credential failure cannot
  # leave new code running against an old .env (argus#383).
  # The config repo is being renamed argus-config -> config: prefer ~/repos/config, fall back to the old path.
  local render_env="${HOME}/repos/config/scripts/render-env.sh"
  [[ -f "$render_env" ]] || render_env="${HOME}/repos/argus-config/scripts/render-env.sh"
  [[ -f "$render_env" ]] \
    || fail "the shared render helper is missing: ${render_env} (the config deploy copy, argus-config until it is renamed; git pull --ff-only there)"

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  # The worker secret is optional, and its absence is the normal pre-cutover state, so its lines
  # leave the template when it is absent: the helper fails closed on any listed key that is missing.
  # Looked up by key; a failed lookup aborts here, before the release is extracted.
  local secrets_json worker_matches worker_token
  secrets_json="$(bws secret list -o json)" \
    || fail "Secrets Manager secret list failed"
  worker_matches="$(jq --arg k "$WORKER_TOKEN_SECRET_KEY" '[.[] | select(.key == $k)] | length' <<< "$secrets_json")"
  [[ "$worker_matches" -le 1 ]] || fail "more than one ${WORKER_TOKEN_SECRET_KEY} secret — remove the extra"
  worker_token="$(jq -r --arg k "$WORKER_TOKEN_SECRET_KEY" \
    '[.[] | select(.key == $k)][0].value // "" | gsub("^\\s+|\\s+$"; "")' <<< "$secrets_json")"
  unset secrets_json

  # The Worker URL is private, so it comes from the config repo's link registry (links.sh)
  # rather than a literal here. MEMORY_WORKER_URL overrides it for tests or a preview.
  local links_sh mcp_url
  if [[ -n "$worker_token" && -z "${MEMORY_WORKER_URL:-}" ]]; then
    links_sh="$(dirname "$render_env")/links.sh"
    [[ -f "$links_sh" ]] || fail "the link registry helper is missing: ${links_sh} (the config deploy copy)"
    mcp_url="$(bash "$links_sh" mcp memory)" || fail "could not resolve the memory MCP link from ${links_sh}"
    [[ "$mcp_url" =~ ^(https?://[^/]+) ]] || fail "the link registry returned no origin for memory: ${mcp_url}"
    MEMORY_WORKER_URL="${BASH_REMATCH[1]}"
  fi


  local -r template="${tmp_dir}/.env.example"
  if [[ -n "$worker_token" ]]; then
    cp "${SRC_DIR}/.env.example" "$template"
  else
    awk -v key="$WORKER_TOKEN_SECRET_KEY" '
      $0 ~ "^# BWS secret " key "([: ]|$)" { skip = 1; next }
      skip && /^[A-Z][A-Z0-9_]*=/ { skip = 0; next }
      { print }' "${SRC_DIR}/.env.example" > "$template"
  fi
  local -r rendered="${tmp_dir}/.env.rendered"
  bash "$render_env" --example "$template" --out "$rendered" \
    || fail "could not render the .env from Secrets Manager (see the keys above)"
  ok "secrets rendered"
  if [[ -n "$worker_token" ]]; then
    ok "${WORKER_TOKEN_SECRET_KEY} present — .env will route memory through the Worker at ${MEMORY_WORKER_URL}"
  else
    ok "${WORKER_TOKEN_SECRET_KEY} absent or blank — .env stays on Supabase"
  fi

  step "[3/6] Downloading release ${latest}"
  gh release download "$latest" --repo "$REPO" --dir "$tmp_dir" --pattern '*.tar.gz'
  mkdir -p "$RUNTIME_DIR"
  # The published tree carries example pins only. A host's live pins are its own config in
  # the installed runtime, so keep them across an upgrade instead of overwriting them with
  # the release's example file.
  local pins_file="${RUNTIME_DIR}/scripts/first-prompt-pins.json" pins_backup=""
  if [[ -f "$pins_file" ]]; then
    pins_backup="${tmp_dir}/first-prompt-pins.host.json"
    cp "$pins_file" "$pins_backup"
  fi
  tar -xzf "$tmp_dir"/*.tar.gz -C "$RUNTIME_DIR"
  if [[ -n "$pins_backup" ]]; then
    mkdir -p "${RUNTIME_DIR}/scripts"
    cp "$pins_backup" "$pins_file"
    ok "release extracted to ${RUNTIME_DIR} (kept the host's first-prompt pins)"
  else
    ok "release extracted to ${RUNTIME_DIR}"
  fi


  step "[4/6] Writing ${RUNTIME_DIR}/.env"
  # Written beside the target and renamed into place, with mode 600 from the first byte, so a
  # reader never sees a half-written .env. The rendered file holds the Secrets Manager values; the
  # lines after it are not private.
  local env_new
  env_new="$(umask 077 && mktemp "${RUNTIME_DIR}/.env.XXXXXX")"
  {
    cat "$rendered"
    printf 'OLLAMA_HOST=http://localhost:11434\n'
    if [[ -n "$worker_token" ]]; then
      printf 'MEMORY_WORKER_URL=%s\n' "$MEMORY_WORKER_URL"
    fi
  } > "$env_new"
  chmod 600 "$env_new"
  mv -f "$env_new" "${RUNTIME_DIR}/.env"
  ok ".env written (chmod 600)"

  step "[5/6] Installing launch script + merging compiled scripts/"
  # ~/.argus/hooks is a symlink to argus-config/hooks on any machine set up by
  # install-wsl2.sh (the deploy-unification work, argus-config#178). That makes
  # source and destination literally the same file, and `cp` refuses outright —
  # which under `set -e` killed this whole step. Only copy when they differ; on
  # a symlinked machine the file is already in place by construction.
  mkdir -p "${HOME}/.argus/hooks"
  local launch_src="${HOME}/repos/config/hooks/mcp-memory-launch.sh"
  [[ -f "$launch_src" ]] || launch_src="${HOME}/repos/argus-config/hooks/mcp-memory-launch.sh"
  local launch_dest="${HOME}/.argus/hooks/mcp-memory-launch.sh"
  if [[ "$(readlink -f "$launch_src")" != "$(readlink -f "$launch_dest")" ]]; then
    cp "$launch_src" "$launch_dest"
    ok "launch script copied"
  else
    ok "launch script already in place (~/.argus/hooks is symlinked to argus-config)"
  fi
  chmod +x "$launch_dest"

  mkdir -p "${RUNTIME_DIR}/scripts"
  rsync -a --include='*.js' --exclude='*' \
    "${RUNTIME_DIR}/dist/scripts/" "${RUNTIME_DIR}/scripts/"
  ok "launch script installed, scripts/ merged (raw .mjs already extracted in step 3)"

  # Owns the full runtime dependency set (stdio server + sync scripts share this
  # node_modules) — pnpm, not npm: an npm install here previously pruned
  # @modelcontextprotocol/sdk and zod, breaking stdio.
  step "[6/6] Installing runtime dependencies"
  cat > "${RUNTIME_DIR}/package.json" << 'EOF'
{
  "name": "@argus/argus-context-mcp-server-runtime",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.12.0",
    "@supabase/supabase-js": "^2.49.0",
    "zod": "^4.4.3"
  }
}
EOF
  pnpm install --prefix "${RUNTIME_DIR}" --silent
  echo "$latest" > "$version_file"
  ok "runtime node_modules installed (sdk + supabase-js + zod); marker updated to ${latest}"

  echo
  echo "✓ argus-context mcp-server deployed (${latest}). Restart Claude Code to activate the claude-memory MCP server."
}

install_units() {
  local env="${1:-}"
  case "$env" in
    wsl2|homelab|laptop) ;;
    *) usage ;;
  esac
  command -v systemctl &>/dev/null || fail "systemctl not found"
  # Symlinks and install scripts only ever run from `deploy`: a unit linked into a
  # main checkout or a worktree would point at code nobody promoted, and at a path
  # that goes away when the worktree does.
  bash "${SRC_DIR}/scripts/require-deploy-checkout.sh"

  local src_dir="${SRC_DIR}/systemd/${env}"
  local dst_dir="${HOME}/.config/systemd/user"
  local unit name dst timers=()
  mkdir -p "$dst_dir"

  step "[1/2] Linking ${env} units into ${dst_dir}"
  for unit in "$src_dir"/*.service "$src_dir"/*.timer; do
    [[ -f "$unit" ]] || continue
    name="$(basename "$unit")"
    dst="${dst_dir}/${name}"
    if [[ -L "$dst" && "$(readlink "$dst")" == "$unit" ]]; then
      ok "${name} already linked"
    elif [[ -e "$dst" && ! -L "$dst" ]]; then
      # A real file is live state someone wrote by hand. Never clobber it.
      warn "${name} is a real file — not touching it (remove it to let this link it)"
      continue
    else
      ln -sfn "$unit" "$dst"
      ok "${name} → ${unit}"
    fi
    [[ "$name" == *.timer ]] && timers+=("$name")
  done

  step "[2/2] Reloading the user manager and enabling timers"
  systemctl --user daemon-reload
  for name in "${timers[@]}"; do
    systemctl --user enable --now "$name"
    ok "${name} enabled"
  done
}

case "$MODE" in
  build-publish) build_publish ;;
  fetch-install) shift; fetch_install "$@" ;;
  install-units) install_units "${2:-}" ;;
  *) usage ;;
esac
