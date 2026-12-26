#!/usr/bin/env bash
# Refuse a manual production deploy or install unless this checkout is exactly what the
# deploy branch holds (argus-config#519, #600). Production moves by promotion (the
# owner's Approve on the ops-hub card); a manual path ships only what that promotion
# shipped.
#
#   bash scripts/require-deploy-checkout.sh
#
# deploy.sh's install-units and the package.json `deploy` script (`wrangler deploy`)
# call this first. It asks origin
# directly (`git ls-remote`), not a possibly stale local ref, and fails closed:
# no deploy branch, an unreachable origin, a different HEAD or uncommitted changes
# to tracked files all stop the deploy with exit 1.
set -euo pipefail

REMOTE="${DEPLOY_REMOTE:-origin}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! repo_root="$(git -C "$here" rev-parse --show-toplevel 2> /dev/null)"; then
  echo "Refusing to deploy: $here is not inside a git checkout." >&2
  exit 1
fi

listing="$(git -C "$repo_root" ls-remote "$REMOTE" refs/heads/deploy 2> /dev/null || true)"
deploy_sha="${listing%%[[:space:]]*}"
if [[ -z "$deploy_sha" ]]; then
  echo "Refusing to deploy: $REMOTE/deploy does not exist (or $REMOTE is unreachable)." >&2
  echo "Production deploys only from the deploy branch. Promote first: the owner's Approve on the ops-hub card." >&2
  exit 1
fi

head_sha="$(git -C "$repo_root" rev-parse HEAD)"
if [[ "$head_sha" != "$deploy_sha" ]]; then
  echo "Refusing to deploy: HEAD is $head_sha but $REMOTE/deploy is $deploy_sha." >&2
  echo "Promote first (the owner's Approve on the ops-hub card), then deploy from a checkout of deploy:" >&2
  echo "  git fetch $REMOTE deploy && git switch --detach $REMOTE/deploy" >&2
  exit 1
fi

if [[ -n "$(git -C "$repo_root" status --porcelain --untracked-files=no)" ]]; then
  echo "Refusing to deploy: the checkout has uncommitted changes to tracked files." >&2
  exit 1
fi
