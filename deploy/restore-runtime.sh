#!/usr/bin/env bash
# Restore the four runtime trees and the application remainder with
# independently killable jobs.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() { echo "restore: $*" >&2; exit 1; }
command -v node >/dev/null 2>&1 || die "node is not on PATH"
[[ -s dist/deployment/restore-one.mjs ]] ||
  die "dist/deployment/restore-one.mjs is missing"
RESTORE_TIMEOUT=${DEPLOY_RESTORE_TIMEOUT_SECONDS:-900}
[[ $RESTORE_TIMEOUT =~ ^[1-9][0-9]*$ ]] ||
  die "DEPLOY_RESTORE_TIMEOUT_SECONDS must be a positive integer"
RESTORE_STARTED=$SECONDS

declare -a RESTORE_PIDS=()

signal_pid() {
  local signal="$1" pid="$2"
  if kill -"$signal" -- "-$pid" 2>/dev/null; then
    return 0
  fi
  if kill -0 -- "-$pid" 2>/dev/null; then
    echo "restore: could not send $signal to process group $pid" >&2
    return 1
  fi
  if kill -"$signal" "$pid" 2>/dev/null; then
    return 0
  fi
  if kill -0 "$pid" 2>/dev/null; then
    echo "restore: could not send $signal to process $pid" >&2
    return 1
  fi
  return 0
}

stop_pids() {
  local grace="$1" pid deadline alive
  shift
  (( $# > 0 )) || return 0
  for pid in "$@"; do
    signal_pid TERM "$pid"
  done
  deadline=$((SECONDS + grace))
  while (( SECONDS < deadline )); do
    alive=0
    for pid in "$@"; do
      if kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null; then
        alive=1
      fi
    done
    (( alive )) || return 0
    sleep 0.2
  done
  for pid in "$@"; do
    signal_pid KILL "$pid"
  done
}

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )) && (( ${#RESTORE_PIDS[@]} > 0 )); then
    if ! stop_pids 5 "${RESTORE_PIDS[@]}"; then
      echo "restore: failed to stop every child after an error" >&2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

restore_one() {
  local capsule="$1" manifest="$2" target="$3" sentinel="$4"
  (
    exec node dist/deployment/restore-one.mjs "$capsule" "$manifest" "$target" "$sentinel"
  ) &
  RESTORE_PIDS+=("$!")
}

restore_one node_modules.pdim node_modules.manifest.json node_modules .pdim-restored
restore_one python_runtime.pdim python_runtime.manifest.json python_runtime .pdim-restored-py
restore_one external_maxcore.pdim external_maxcore.manifest.json external/maxcore .pdim-restored-maxcore
restore_one external_pdim.pdim external_pdim.manifest.json external/pdim .pdim-restored-pdim
restore_one app_remainder.pdim app_remainder.manifest.json . .pdim-restored-app-remainder

echo "restore: started ${#RESTORE_PIDS[@]} verified capsule restores in parallel"
pending=("${RESTORE_PIDS[@]}")
failed=0
timed_out=0
while (( ${#pending[@]} > 0 )); do
  next=()
  for pid in "${pending[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      next+=("$pid")
      continue
    fi
    if wait "$pid"; then
      status=0
    else
      status=$?
    fi
    if (( status != 0 )); then
      failed=$status
      break 2
    fi
  done
  pending=("${next[@]}")
  if (( SECONDS - RESTORE_STARTED >= RESTORE_TIMEOUT )); then
    timed_out=1
    break
  fi
  if (( ${#pending[@]} > 0 )); then sleep 0.2; fi
done

if (( failed != 0 || timed_out != 0 )); then
  if ! stop_pids 5 "${RESTORE_PIDS[@]}"; then
    echo "restore: failed to stop every child after a restore error" >&2
  fi
  RESTORE_PIDS=()
  if (( timed_out != 0 )); then
  die "capsule restore exceeded ${RESTORE_TIMEOUT}s"
  fi
  die "capsule restore failed with status $failed"
fi

RESTORE_PIDS=()
echo "restore: all five capsules restored in $((SECONDS - RESTORE_STARTED))s"
