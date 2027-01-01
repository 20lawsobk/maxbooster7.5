#!/usr/bin/env bash
# Start Max Booster on a Reserved VM.
#
# Finds a folder that takes temporary files, checks the compressed image and
# required secrets, holds the liveness port while capsules restore, sets every
# port and mode, then replaces itself with the cluster entry point so the
# platform's SIGTERM reaches node directly.
#
# Deployment settings:  run = ["bash", "deploy/start.sh"]
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() { echo "start: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node is not on PATH"

export NODE_ENV=production

# ── A folder for temporary files, and a home ─────────────────────────
# A published machine does not promise a writable /tmp. On Replit's Reserved VM
# the first mktemp of this script answered "Permission denied", the start ended
# before the liveness port was bound, and the publish stopped at "crash loop
# detected". So nothing here trusts /tmp by name: the first folder that really
# takes a file becomes TMPDIR for this script and for every part it starts
# (node, Python and the shell tools all read TMPDIR).
takes_files() {
  local dir=$1 probe
  [[ -n $dir ]] || return 1
  mkdir -p -- "$dir" 2>/dev/null || return 1
  probe=$(mktemp -p "$dir" .write-test.XXXXXX 2>/dev/null) || return 1
  rm -f -- "$probe"
}

describe_dir() {
  local listing mode owner group
  if listing=$(ls -ldn -- "$1" 2>/dev/null); then
    read -r mode _ owner group _ <<<"$listing"
    printf '%s, owner %s:%s' "$mode" "$owner" "$group"
  else
    printf 'not there'
  fi
}

APP_TMP="$PWD/.runtime/tmp"
asked_tmp=${TMPDIR:-/tmp}
RUNTIME_TMP=""
for candidate in "${TMPDIR:-}" /tmp "$APP_TMP" "${HOME:+$HOME/.cache/maxbooster/tmp}" /dev/shm; do
  if takes_files "$candidate"; then
    RUNTIME_TMP=${candidate%/}
    break
  fi
done
[[ -n $RUNTIME_TMP ]] ||
  die "no folder takes temporary files (tried ${TMPDIR:-no TMPDIR}, /tmp, $APP_TMP, ${HOME:-no HOME}/.cache/maxbooster/tmp, /dev/shm; running as uid $(id -u))"
if [[ $RUNTIME_TMP != "${asked_tmp%/}" ]]; then
  echo "start: $asked_tmp does not take files here ($(describe_dir "$asked_tmp"); running as uid $(id -u)); temporary files go to $RUNTIME_TMP"
  # On a machine like that, say what else it is like: the next surprise is read from this line.
  facts=""
  for place in /tmp /dev/shm "$PWD" "${HOME:-}"; do
    [[ -n $place ]] || continue
    if probe=$(mktemp -p "$place" .write-test.XXXXXX 2>/dev/null); then
      rm -f -- "$probe"
      facts+=" $place=writable"
    else
      facts+=" $place=refused($(describe_dir "$place"))"
    fi
  done
  echo "start: this machine:$facts"
fi
if [[ $RUNTIME_TMP == "$APP_TMP" ]]; then
  # This folder is ours alone, so what an earlier start left in it is rubbish.
  if ! find "$APP_TMP" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; then
    echo "start: WARNING: could not clear old temporary files in $APP_TMP" >&2
  fi
fi
export TMPDIR=$RUNTIME_TMP

# Tools keep their caches and settings in HOME; give them one that can be written.
if ! takes_files "${HOME:-}"; then
  echo "start: HOME (${HOME:-not set}) does not take files here; using $PWD/.runtime/home"
  export HOME="$PWD/.runtime/home"
  takes_files "$HOME" || die "the app folder $PWD does not take files either (running as uid $(id -u)); nothing can be restored or started here"
fi

# Defaults only; a value already in the environment (a secret or platform
# setting) always wins. PORT is the single public port; every other port is a
# distinct, unprivileged loopback port.
defaults=(
  PORT=5000
  MAXCORE_LOCAL=1
  PDIM_FORCE_REMOTE=0
  MAXCORE_SERVING_RELEASE=live-awareness
  STRIPE_ALLOW_CATALOG_PROVISIONING=0
  MAXCORE_LOCAL_PORT=8090
  MODEL_API_PORT=9878
  MODEL_API_HEALTH_PORT=9879
  LOCAL_PDIM_PORT=5556
  BOOSTERSTATE_SIDECAR_PORT=9877
  DNS_AUTHORITY_PORT=1053
  DNS_API_PORT=8080
  DNS_NODE_LOCAL=1
  DNS_NODE_LOCAL_PORT=5353
  DNS_NODE_LOCAL_HEALTH_PORT=5380
  # The disk of a published app is replaced at every publish. Sessions, queues,
  # finished media and learning history therefore live in App Storage, in a
  # namespace of their own that the workspace preview never opens.
  PDIM_PERSISTENCE=app-storage
  PDIM_BUCKET_NAMESPACE=maxbooster-production-v1
  PDIM_BUCKET_CREATE_IF_EMPTY=1
)
for pair in "${defaults[@]}"; do
  name=${pair%%=*}
  [[ -n ${!name:-} ]] || export "$name=${pair#*=}"
done

declare -a CHILD_PIDS=()
STUB_PID=""
STUB_LOG=""

signal_pid() {
  local signal="$1" pid="$2"
  if kill -"$signal" -- "-$pid" 2>/dev/null; then
    return 0
  fi
  if kill -0 -- "-$pid" 2>/dev/null; then
    echo "start: could not send $signal to process group $pid" >&2
    return 1
  fi
  if kill -"$signal" "$pid" 2>/dev/null; then
    return 0
  fi
  if kill -0 "$pid" 2>/dev/null; then
    echo "start: could not send $signal to process $pid" >&2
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
  if (( ${#CHILD_PIDS[@]} > 0 )); then
    if ! stop_pids 5 "${CHILD_PIDS[@]}"; then
      echo "start: failed to stop every restore child during cleanup" >&2
      (( status != 0 )) || status=1
    fi
  fi
  if [[ -n $STUB_PID ]]; then
    if ! stop_pids 5 "$STUB_PID"; then
      echo "start: failed to stop the liveness stub during cleanup" >&2
      (( status != 0 )) || status=1
    fi
  fi
  if [[ -n $STUB_LOG ]]; then
    rm -f -- "$STUB_LOG"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

start_stub() {
  STUB_LOG=$(mktemp)
  node scripts/boot-stub-server.mjs >"$STUB_LOG" 2>&1 &
  STUB_PID=$!
  for _ in {1..150}; do
    if grep -Fq "[boot-stub] listening on 0.0.0.0:$PORT " "$STUB_LOG"; then
      cat "$STUB_LOG"
      return 0
    fi
    if ! kill -0 "$STUB_PID" 2>/dev/null; then
      cat "$STUB_LOG" >&2
      die "boot-stub liveness server exited before binding port $PORT"
    fi
    sleep 0.1
  done
  cat "$STUB_LOG" >&2
  die "boot-stub liveness server did not bind port $PORT within 15 seconds"
}

stop_stub() {
  [[ -n $STUB_PID ]] || return 0
  stop_pids 5 "$STUB_PID"
  local status=0
  if wait "$STUB_PID"; then
    status=0
  else
    status=$?
  fi
  STUB_PID=""
  (( status == 0 )) || die "boot-stub exited with status $status"
  echo "start: liveness stub stopped; handing port $PORT to the cluster"
}

# Bind the liveness port first so the platform's startup healthcheck gets 200
# immediately; if any preflight check below fails, cleanup() stops the stub.
start_stub
bash deploy/check-artifacts.sh image || die "compressed build output is incomplete; run deploy/build.sh first"
[[ -n ${SESSION_SECRET:-} ]] || die "SESSION_SECRET is not set"
[[ -n ${NEON_PRIMARY_URL:-}${NEON_DATABASE_URL:-}${DATABASE_URL:-} ]] ||
  die "no database URL: set NEON_PRIMARY_URL, NEON_DATABASE_URL or DATABASE_URL"

if [[ $PDIM_PERSISTENCE != app-storage ]]; then
  echo "start: WARNING: PDIM_PERSISTENCE=$PDIM_PERSISTENCE keeps data on this machine only; the next publish erases it" >&2
fi

bash deploy/restore-runtime.sh &
RESTORE_PID=$!
CHILD_PIDS+=("$RESTORE_PID")
if wait "$RESTORE_PID"; then
  RESTORE_PID=""
else
  status=$?
  CHILD_PIDS=()
  RESTORE_PID=""
  die "runtime restore failed with status $status"
fi
CHILD_PIDS=()
if ! bash deploy/check-artifacts.sh restored; then
  die "capsule restore did not produce all required artifacts and sentinels"
fi
stop_stub
trap - EXIT INT TERM
if [[ -n $STUB_LOG ]]; then
  rm -f -- "$STUB_LOG"
  STUB_LOG=""
fi

exec node dist/cluster.mjs
