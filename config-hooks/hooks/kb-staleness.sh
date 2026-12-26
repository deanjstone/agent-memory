#!/usr/bin/env bash
# Says at SessionStart when a vault has stopped publishing.
#
# Independent of kb-sync by construction: it never reads kb-sync's log,
# exit status or unit state, and it asks the remote itself (`git ls-remote`)
# rather than trusting the origin/main tracking ref that kb-sync maintains.
# The question is answered from git alone — which local commits does the real
# remote not have, and how long have they been waiting?
#
# Stalled publishing can be plain in git the whole time and reported by nothing: a hook
# killed rather than failing leaves local commits stranded, and repeated kb-sync failures
# can go unnoticed.
#
# Read-only: no fetch, no lock, no write to the vault — ls-remote changes no
# ref. Contract mirrors carryover-signal.sh: never fails session start, prints
# nothing when every vault is healthy.
#
# Age is capped at machine uptime. A commit made at last night's SessionEnd on
# a laptop that slept before the timer fired is hours old at the morning's
# first session, but sync has only had minutes to publish it.

set -uo pipefail

command -v git >/dev/null 2>&1 || exit 0

THRESHOLD_HOURS="${KB_STALE_HOURS:-4}"
THRESHOLD=$(( THRESHOLD_HOURS * 3600 ))
REMOTE_TIMEOUT="${KB_STALENESS_REMOTE_TIMEOUT:-4}"
UPTIME_FILE="${KB_STALENESS_UPTIME_FILE:-/proc/uptime}"
read -r -a VAULTS <<< "${KB_STALENESS_DIRS:-$HOME/vault-a $HOME/vault-b}"

export GIT_TERMINAL_PROMPT=0

NOW="$(date +%s)"
UPTIME=""
if read -r up _ < "$UPTIME_FILE" 2>/dev/null; then
  UPTIME="${up%%.*}"
fi

# Seconds since $1 (epoch), capped at uptime.
waited() {
  local age=$(( NOW - $1 ))
  if [ -n "$UPTIME" ] && [ "$UPTIME" -lt "$age" ]; then
    age="$UPTIME"
  fi
  echo "$age"
}

check_vault() {
  local dir="$1" name head remote_sha tracking base notes=""
  name="$(basename "$dir")"
  [ -d "$dir/.git" ] || return 0
  head="$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null)" || return 0
  tracking="$(git -C "$dir" rev-parse -q --verify refs/remotes/origin/main 2>/dev/null)"

  remote_sha="$(timeout "$REMOTE_TIMEOUT" git -C "$dir" ls-remote origin refs/heads/main 2>/dev/null | cut -f1)"

  if [ -z "$remote_sha" ]; then
    base="$tracking"
    notes=" (remote unreachable — judged against the last fetched origin/main)"
  elif git -C "$dir" cat-file -e "${remote_sha}^{commit}" 2>/dev/null; then
    base="$remote_sha"
  else
 # Origin holds commits this clone has never fetched.
    base="$tracking"
  fi
  [ -n "$base" ] || return 0

  local count oldest age
  count="$(git -C "$dir" rev-list --count "${base}..${head}" 2>/dev/null || echo 0)"
  if [ "$count" -gt 0 ]; then
    oldest="$(git -C "$dir" log --format=%ct "${base}..${head}" 2>/dev/null | sort -n | head -1)"
    age="$(waited "$oldest")"
    if [ "$age" -ge "$THRESHOLD" ]; then
      git -C "$dir" merge-base --is-ancestor "$base" "$head" 2>/dev/null \
        || notes=" (diverged from origin/main)${notes}"
      echo "Vault sync: ${name} has ${count} unpublished commit(s), oldest $(( age / 3600 ))h — publishing has stopped${notes}. Check the vault sync timer's journal."
    fi
  fi

 # Not pulling: the real remote has moved past what this clone last fetched.
  if [ -n "$remote_sha" ] && ! git -C "$dir" merge-base --is-ancestor "$remote_sha" "${tracking:-$head}" 2>/dev/null; then
    local fetched
    fetched="$(stat -c %Y "$dir/.git/FETCH_HEAD" 2>/dev/null || echo 0)"
    age="$(waited "$fetched")"
    if [ "$age" -ge "$THRESHOLD" ]; then
      echo "Vault sync: origin/main has moved but ${name} has not fetched in $(( age / 3600 ))h. Check the vault sync timer's journal."
    fi
  fi
}

# Syncthing conflict copies pile up unseen when a device reconnects. A name is
# `<stem>.sync-conflict-<YYYYMMDD>-<HHMMSS>-<DEVICEID>.<ext>`; git's own
# directory and Syncthing's.stversions archive (where a deleted copy lands,
# renamed `<name>~<timestamp>`) are skipped. Any copy is worth a line: the first one is the cheap
# one to deal with.
check_conflicts() {
  local dir="$1" name count devices sample
  name="$(basename "$dir")"
  [ -d "$dir" ] || return 0
  local found=()
  mapfile -t found < <(find "$dir" \( -path "$dir/.git" -o -path "$dir/.stversions" \) -prune -o -type f \
    -name '*.sync-conflict-[0-9]*-[0-9]*-[A-Z0-9]*' -print 2>/dev/null | sort)
  count="${#found[@]}"
  [ "$count" -gt 0 ] || return 0
  devices="$(printf '%s\n' "${found[@]}" \
    | sed -E 's/.*\.sync-conflict-[0-9]{8}-[0-9]{6}-([A-Z0-9]{7}).*/\1/' | sort | uniq -c \
    | awk '{ printf "%s%s x%s", sep, $2, $1; sep = ", " }')"
  sample="${found[0]#"$dir"/}"
  echo "Sync conflicts: ${name} has ${count} Syncthing conflict cop$([ "${count}" -eq 1 ] && echo y || echo ies) from ${devices} (e.g. ${sample}). A burst means a bulk write collided with another device; compare each copy with the real file before deleting, and find the writer."
}

# Each vault waits on its own `git ls-remote`, so they are checked together and printed in
# order. Pipes, not temp files: a full or missing temp dir must not hide a warning.
readers=()
for vault in "${VAULTS[@]}"; do
  exec {reader}< <(check_vault "$vault" 2>/dev/null; check_conflicts "$vault" 2>/dev/null)
  readers+=("$reader")
done
for reader in "${readers[@]}"; do
  cat <&"$reader"
done

exit 0
