#!/usr/bin/env bash
# Point the x-daily-pull units in the user's systemd directory at a checkout's systemd/
# directory, then reload the user manager. Usage: link-units.sh <src-dir> <dest-dir>.
#
# A symlink already in dest is repointed, so a unit left linked into a retired checkout moves
# to this one. A regular file in dest is refused: it is hand-written and only the owner
# replaces it. An enabled timer is restarted so a changed schedule takes effect; a disabled
# one is left as it is. Systemctl is SYSTEMCTL (default systemctl), so tests can stub it.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: link-units.sh <src-dir> <dest-dir>" >&2
  exit 2
fi

SRC_DIR="$1"
DEST_DIR="$2"
SYSTEMCTL_BIN="${SYSTEMCTL:-systemctl}"
TIMER_UNIT="x-daily-pull.timer"

# A CI runner job has no XDG_RUNTIME_DIR, so systemctl --user cannot reach the user manager.
# Point it at the user's runtime directory when that exists, as homelab's deploy-service.sh does.
RUNTIME_USER_ROOT="${RUNTIME_USER_ROOT:-/run/user}"
if [[ -z "${XDG_RUNTIME_DIR:-}" && -d "${RUNTIME_USER_ROOT}/$(id -u)" ]]; then
  export XDG_RUNTIME_DIR="${RUNTIME_USER_ROOT}/$(id -u)"
fi

mkdir -p "$DEST_DIR"

for unit_path in "$SRC_DIR"/*.service "$SRC_DIR"/*.timer; do
  unit_name="$(basename "$unit_path")"
  dest_path="$DEST_DIR/$unit_name"
  if [[ -e "$dest_path" && ! -L "$dest_path" ]]; then
    echo "link-units: $dest_path is a regular file, not a symlink; move it aside and re-run" >&2
    exit 1
  fi
  ln -sfn "$unit_path" "$dest_path"
  echo "link-units: $dest_path -> $unit_path"
done

# The enable link (timers.target.wants) is a second symlink to the timer. Repoint one that exists,
# so a timer enabled from a retired checkout follows the new unit. A timer that is not enabled has
# no such link and none is created, so a disabled timer stays disabled.
wants_link="$DEST_DIR/timers.target.wants/$TIMER_UNIT"
if [[ -L "$wants_link" ]]; then
  ln -sfn "$DEST_DIR/$TIMER_UNIT" "$wants_link"
  echo "link-units: repointed the enable link $wants_link -> $DEST_DIR/$TIMER_UNIT"
fi

"$SYSTEMCTL_BIN" --user daemon-reload

timer_state="$("$SYSTEMCTL_BIN" --user is-enabled "$TIMER_UNIT" 2>/dev/null || true)"
if [[ "$timer_state" == "enabled" ]]; then
  "$SYSTEMCTL_BIN" --user try-restart "$TIMER_UNIT"
  echo "link-units: restarted $TIMER_UNIT"
else
  echo "link-units: $TIMER_UNIT is not enabled; not restarted"
fi

bash "$(dirname "${BASH_SOURCE[0]}")/check-unit-links.sh" "$SRC_DIR" "$DEST_DIR"
