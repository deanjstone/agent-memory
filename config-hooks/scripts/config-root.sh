#!/usr/bin/env bash
# The one place that knows where the config checkout's deploy copy is (reduced copy for
# this cut). Source it; it runs nothing.
#
# config_deploy_copy the deploy copy's absolute path
# config_dirname its directory name under the repos root
#
# Overrides: ARGUS_CONFIG_PRIMARY (a full path), ARGUS_CONFIG_DIRNAME (a name under
# REPOS_ROOT, default ~/repos).

config_dirname() {
  if [[ -n "${ARGUS_CONFIG_PRIMARY:-}" ]]; then
    basename "${ARGUS_CONFIG_PRIMARY%/}"
    return 0
  fi
  if [[ -n "${ARGUS_CONFIG_DIRNAME:-}" ]]; then
    printf '%s\n' "$ARGUS_CONFIG_DIRNAME"
    return 0
  fi
  printf '%s\n' "config"
}

config_deploy_copy() {
  if [[ -n "${ARGUS_CONFIG_PRIMARY:-}" ]]; then
    printf '%s\n' "${ARGUS_CONFIG_PRIMARY%/}"
    return 0
  fi
  printf '%s/%s\n' "${REPOS_ROOT:-$HOME/repos}" "$(config_dirname)"
}
