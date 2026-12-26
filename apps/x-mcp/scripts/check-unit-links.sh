#!/usr/bin/env bash
# Fail unless every unit in <src-dir> is a symlink in <dest-dir> that resolves to the same
# file in <src-dir>. Usage: check-unit-links.sh <src-dir> <dest-dir>.
# Prints one line per unit that is missing, not a symlink, or linked elsewhere, and exits 1.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: check-unit-links.sh <src-dir> <dest-dir>" >&2
  exit 2
fi

SRC_DIR="$1"
DEST_DIR="$2"
TIMER_UNIT="x-daily-pull.timer"
failures=0

# A path inside a GitHub Actions runner's per-job workspace is removed when the job ends, so a
# link into it goes dead. The runner's work root is .../_work/, and GITHUB_WORKSPACE names the
# checkout when the script runs inside a job.
is_runner_path() {
  local path="$1"
  [[ "$path" == */_work/* ]] && return 0
  [[ -n "${GITHUB_WORKSPACE:-}" && "$path" == "$(readlink -f "$GITHUB_WORKSPACE")"/* ]] && return 0
  return 1
}

for unit_path in "$SRC_DIR"/*.service "$SRC_DIR"/*.timer; do
  unit_name="$(basename "$unit_path")"
  dest_path="$DEST_DIR/$unit_name"
  if [[ ! -L "$dest_path" ]]; then
    echo "check-unit-links: $unit_name is not linked in $DEST_DIR" >&2
    failures=$((failures + 1))
    continue
  fi
  actual="$(readlink -f "$dest_path")"
  expected="$(readlink -f "$unit_path")"
  if [[ "$actual" != "$expected" ]]; then
    echo "check-unit-links: $unit_name links to $actual, expected $expected" >&2
    failures=$((failures + 1))
  fi
  if is_runner_path "$actual"; then
    echo "check-unit-links: $unit_name resolves inside a CI runner workspace ($actual); it would vanish when the job ends" >&2
    failures=$((failures + 1))
  fi
done

wants_link="$DEST_DIR/timers.target.wants/$TIMER_UNIT"
if [[ -L "$wants_link" ]]; then
  wants_actual="$(readlink -f "$wants_link")"
  timer_expected="$(readlink -f "$SRC_DIR/$TIMER_UNIT")"
  if [[ "$wants_actual" != "$timer_expected" ]]; then
    echo "check-unit-links: the enable link $wants_link resolves to $wants_actual, expected $timer_expected" >&2
    failures=$((failures + 1))
  fi
fi

if [[ $failures -gt 0 ]]; then
  exit 1
fi
echo "check-unit-links: all units link to $SRC_DIR"
