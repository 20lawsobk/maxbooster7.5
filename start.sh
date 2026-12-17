#!/bin/bash
# Production start: one linear pass, top to bottom.
#
#   1. find Node            4. restore the five capsules in parallel
#   2. validate the ports   5. start sidecars, release the stub's port
#   3. bind the liveness    6. run the cluster until it exits or is stopped
#      stub on $PORT
#
#   bash start.sh                 full start (the deployment run command)
#   bash start.sh --skip-restore  dependencies are already unpacked (npm start):
#                                 DEPLOY_NODE_BIN is required, no stub, no restore
#
# The liveness stub answers the platform's health check on $PORT until the
# cluster takes the port over; it is not a readiness signal. Readiness is
# logged separately once /api/ready reports the application ready.
#
# The ztoc lazy-loading note: [ -x node ] calls stat() and sees nothing for a
# lazily loaded path. Running the binary triggers the fetch, so Node is
# verified by executing it, never by checking that the file exists.
#
# All work is in main(), which bash parses completely before running it: the
# application-remainder capsule can rewrite this very file while it restores.

NODE_BIN=''
STUB_PID=''
SKIP_RESTORE=0
CLUSTER_PID=''
declare -a RESTORE_PIDS=()
declare -a SIDECAR_PIDS=()
STOPPING=0

log()   { echo "[start.sh] $*"; }
warn()  { echo "[start.sh] WARNING: $*" >&2; }
fatal() { echo "[start.sh] FATAL: $*" >&2; exit 1; }

# ── Process ownership ────────────────────────────────────────────────────────
# Every background process is started in its own process group (set -m in
# main), so stopping one stops what it started.

# stop_pids GRACE_SECONDS PID...: TERM each group, wait for all to exit, KILL the rest.
stop_pids() {
  local grace="$1" pid alive deadline
  shift
  (( $# > 0 )) || return 0

  for pid in "$@"; do
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  done

  deadline=$((SECONDS + grace))
  while (( SECONDS < deadline )); do
    alive=0
    for pid in "$@"; do
      if kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null; then alive=1; fi
    done
    (( alive )) || return 0
    sleep 0.2
  done

  for pid in "$@"; do
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
  done
}

# Stop everything this script started. The cluster gets the 26 s graceful
# drain its workers need; the rest get 5 s.
stop_everything() {
  local -a pids
  (( STOPPING )) && return 0
  STOPPING=1

  if [[ -n $CLUSTER_PID ]]; then
    stop_pids 26 "$CLUSTER_PID"
    wait "$CLUSTER_PID" 2>/dev/null
    CLUSTER_PID=''
  fi

  pids=("${RESTORE_PIDS[@]}" "${SIDECAR_PIDS[@]}")
  [[ -n $STUB_PID ]] && pids+=("$STUB_PID")
  stop_pids 5 "${pids[@]}"
  RESTORE_PIDS=() SIDECAR_PIDS=() STUB_PID=''
}

on_signal() {
  trap '' TERM INT HUP
  log "received $1; stopping"
  stop_everything
  exit "$2"
}

on_exit() {
  local status=$?
  trap - EXIT
  stop_everything
  exit "$status"
}

# ── 1. Locate Node ───────────────────────────────────────────────────────────
try_node() {
  [[ -n $1 ]] || return 1
  if "$1" --version >/dev/null 2>&1; then
    NODE_BIN="$1"
    return 0
  fi
  return 1
}

find_node() {
  local root="$1" helper candidate

  # a) Portable Node fetched during the build: first choice.
  try_node "$root/.node_bin/node" && { log "node [a] bundled: $NODE_BIN"; return 0; }

  # b) PATH (development, CI, or a wired nix-profile).
  try_node "$(command -v node 2>/dev/null)" && { log "node [b] PATH: $NODE_BIN"; return 0; }

  # c, d) Replit's pid2 helper, on PATH or by glob.
  for helper in "$(command -v available-pid2-node-paths 2>/dev/null)" \
                /nix/store/*-replit-runtime-path/bin/available-pid2-node-paths; do
    [[ -n $helper && -f $helper ]] || continue
    while IFS= read -r candidate; do
      try_node "$candidate" && { log "node [c] pid2: $NODE_BIN"; return 0; }
    done < <("$helper" 2>/dev/null)
  done

  # e) nix-profile, f) standard paths, g) any Node in /nix/store.
  for candidate in /home/runner/.nix-profile/bin/node \
                   /usr/local/bin/node /usr/bin/node /bin/node \
                   /nix/store/*-nodejs-22*/bin/node /nix/store/*-nodejs-*/bin/node; do
    try_node "$candidate" && { log "node [e-g] $candidate"; return 0; }
  done

  echo "[start.sh] FATAL: cannot locate node binary" >&2
  echo "[start.sh]   PATH=$PATH" >&2
  echo "[start.sh]   bundled .node_bin/node: $(ls -lh "$root/.node_bin/node" 2>/dev/null || echo missing)" >&2
  echo "[start.sh]   .node_bin/node exec test: $("$root/.node_bin/node" --version 2>&1 || echo failed)" >&2
  echo "[start.sh]   /nix/store/*-nodejs-* count: $(ls -d /nix/store/*-nodejs-* 2>/dev/null | wc -l)" >&2
  return 1
}

# ── 4. Capsule restore ───────────────────────────────────────────────────────
# restore-one.mjs <capsule> <manifest> <target> <sentinel> is a no-op when the
# sentinel exists, so a restart (or a rehearsal that restored in advance) is fast.
restore_capsules() {
  local started=$SECONDS cpus per_task limit="${DEPLOY_RESTORE_TIMEOUT_SECONDS:-900}"
  local -a row pending next
  local spec pid status failed=0 timed_out=0 restore_data=0

  [[ $limit =~ ^[1-9][0-9]*$ ]] ||
    fatal "DEPLOY_RESTORE_TIMEOUT_SECONDS must be a positive integer; received \"$limit\""
  [[ -f dist/deployment/restore-one.mjs ]] ||
    fatal 'dist/deployment/restore-one.mjs is missing; rebuild runtime artifacts'

  # Share the machine between the five restores instead of letting each one
  # size its decompression workers for all of it.
  cpus=$("$NODE_BIN" --input-type=module -e \
    'import {deploymentWorkerBudget} from "./dist/deployment/capacity.mjs"; console.log(deploymentWorkerBudget());') ||
    fatal 'cannot determine CPU capacity (dist/deployment/capacity.mjs)'
  per_task=$(( cpus / 5 ))
  (( per_task >= 1 )) || per_task=1

  if [[ -f dist/deployment/runtime-data-required ||
        -f dist/deployment/runtime-data-backup.json ]]; then
    restore_data=1
  fi

  log "restoring capsules in parallel (${per_task} CPU each, ${limit}s limit)"

  # capsule-name manifest-name target sentinel
  for spec in \
    'app_remainder app_remainder . .pdim-restored-app' \
    'node_modules node_modules node_modules .pdim-restored' \
    'python_runtime python_runtime python_runtime .pdim-restored-py' \
    'external_maxcore external_maxcore external/maxcore .pdim-restored-maxcore' \
    'external_pdim external_pdim external/pdim .pdim-restored-pdim'; do
    read -r -a row <<<"$spec"
    (
      export DEPLOY_TASK_CPU="$per_task"
      "$NODE_BIN" dist/deployment/restore-one.mjs \
        "${row[0]}.pdim" "${row[1]}.manifest.json" "${row[2]}" "${row[3]}" || exit $?

      # Runtime data needs node_modules, so it follows that restore.
      if [[ ${row[0]} == node_modules && $restore_data == 1 ]]; then
        "$NODE_BIN" dist/deployment/restore-runtime-data.mjs
      fi
    ) &
    RESTORE_PIDS+=("$!")
  done

  # Wait for all five. The first failure, or the time limit, stops the rest.
  pending=("${RESTORE_PIDS[@]}")
  while (( ${#pending[@]} > 0 )); do
    next=()
    for pid in "${pending[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then
        next+=("$pid")
        continue
      fi
      wait "$pid"
      status=$?
      if (( status != 0 )); then failed=$status; break 2; fi
    done
    pending=("${next[@]}")

    if (( SECONDS - started > limit )); then timed_out=1; break; fi
    (( ${#pending[@]} > 0 )) && sleep 0.2
  done

  if (( failed != 0 || timed_out )); then
    stop_pids 5 "${RESTORE_PIDS[@]}"
    RESTORE_PIDS=()
    (( timed_out )) && fatal "capsule restore exceeded ${limit}s"
    fatal "capsule restore failed (exit $failed); see the restore output above"
  fi

  RESTORE_PIDS=()
  log "all capsules restored in $((SECONDS - started))s"
}

# ── 5. Python, sidecars ──────────────────────────────────────────────────────
service_healthy() {
  "$NODE_BIN" --input-type=module -e '
    try {
      const response = await fetch(`http://127.0.0.1:${process.argv[1]}/health`, {signal: AbortSignal.timeout(1000)});
      process.exit(response.status === 200 ? 0 : 1);
    } catch { process.exit(1); }
  ' "$1" >/dev/null 2>&1
}

tcp_port_open() {
  "$NODE_BIN" --input-type=module -e '
    import net from "node:net";
    const socket = net.createConnection({ host: "127.0.0.1", port: Number(process.argv[1]) });
    const finish = status => { socket.destroy(); process.exit(status); };
    socket.setTimeout(750, () => finish(1));
    socket.once("connect", () => finish(0));
    socket.once("error", () => finish(1));
  ' "$1" >/dev/null 2>&1
}

# Never use bare 'python3': the Replit python wrapper (a Go binary) panics
# when Python is not configured in the minimal run container.
PYENV_ACTIVATED=0
activate_python() {
  local dir suffix py
  for dir in "$PWD/python_runtime" "$PWD/.venv"; do
    for suffix in bin/python3 bin/python; do
      py="$dir/$suffix"
      if [[ -f $py ]] && "$py" --version >/dev/null 2>&1; then
        export PATH="$dir/bin:$PATH" VIRTUAL_ENV="$dir"
        log "Python venv activated ($("$py" --version 2>&1)): $dir/"
        PYENV_ACTIVATED=1
        return 0
      fi
    done
  done
  warn '.venv Python not functional; Python features disabled (video/audio analysis unavailable)'
}

start_boosterstate() {
  local bin=''
  if service_healthy "$BOOSTERSTATE_SIDECAR_PORT"; then
    log 'boosterstate already running'
    return 0
  fi

  if [[ -x ./bin/boosterstate ]]; then
    bin=./bin/boosterstate
  elif [[ -x ./boosterstate/target/release/boosterstate ]]; then
    bin=./boosterstate/target/release/boosterstate
  fi

  if [[ -z $bin ]]; then
    warn 'boosterstate binary not found; skipping sidecar'
    return 0
  fi

  BOOSTERSTATE_PORT="$BOOSTERSTATE_SIDECAR_PORT" "$bin" &
  SIDECAR_PIDS+=("$!")
  log "boosterstate started (pid $!) on internal port $BOOSTERSTATE_SIDECAR_PORT via $bin"
}

# Optional legacy Python AI content sidecar (consumed by pythonAIService.ts).
start_legacy_ai_sidecar() {
  local py='' candidate

  if [[ ${ENABLE_LEGACY_AI_SIDECAR:-0} != 1 ]]; then
    log 'legacy Python AI sidecar disabled; AI requests must use MaxCore Digital GPU'
    return 0
  fi

  if service_healthy "$PYTHON_AI_PORT"; then
    log "Python AI Content Sidecar already healthy on configured port $PYTHON_AI_PORT"
    return 0
  fi
  if tcp_port_open "$PYTHON_AI_PORT"; then
    fatal "configured Python AI port $PYTHON_AI_PORT is occupied by a service that failed its health check"
  fi

  # Prefer the venv Python activated above, then well-known paths, then the
  # Nix store (running it triggers the ztoc lazy load).
  if (( PYENV_ACTIVATED )) && command -v python3 >/dev/null 2>&1; then
    py=$(command -v python3)
  fi
  if [[ -z $py ]]; then
    for candidate in /home/runner/.nix-profile/bin/python3 /usr/bin/python3 /usr/local/bin/python3 \
               /nix/store/*-python3-3*/bin/python3 /nix/store/*-python3.*/bin/python3 \
               /nix/store/*-python-3*/bin/python3 /nix/store/*-python-wrapped*/bin/python3 \
               /nix/store/*-python3*/bin/python3; do
      if [[ -f $candidate ]] && "$candidate" --version >/dev/null 2>&1; then py=$candidate; break; fi
    done
  fi
  [[ -n $py ]] ||
    fatal "Python runtime is required for configured port $PYTHON_AI_PORT but is unavailable"

  PYTHON_AI_PORT="$PYTHON_AI_PORT" "$py" server/services/ai_content_sidecar.py \
    >> /tmp/ai_content_sidecar.log 2>&1 &
  SIDECAR_PIDS+=("$!")
  log "Python AI Content Sidecar started (pid $!) on port $PYTHON_AI_PORT via $py"
}

# The gateway is transport and orchestration only. AI inference stays in
# MaxCore's Digital GPU/HyperGPU path; no local model fallback exists here.
start_gateway() {
  local i

  if service_healthy "$VIDEO_DIFFUSION_PORT"; then
    log 'MaxCore Diffusion Gateway already running'
    return 0
  fi
  if [[ ! -f dist/gateway.mjs ]]; then
    warn 'dist/gateway.mjs not found; Diffusion Gateway not started'
    return 0
  fi

  "$NODE_BIN" dist/gateway.mjs >> /tmp/diffusion_gateway.log 2>&1 &
  SIDECAR_PIDS+=("$!")
  log "MaxCore Diffusion Gateway started (pid $!) on port $VIDEO_DIFFUSION_PORT"

  # The cluster checks the gateway on boot, so wait until it listens.
  for i in {1..20}; do
    service_healthy "$VIDEO_DIFFUSION_PORT" && return 0
    sleep 0.5
  done
  warn "Diffusion Gateway did not answer /health on port $VIDEO_DIFFUSION_PORT within 10s; continuing"
}

# The real server binds the stub's port next, so the stub must release it first.
release_stub() {
  [[ -n $STUB_PID ]] || return 0

  if kill -0 "$STUB_PID" 2>/dev/null; then
    stop_pids 5 "$STUB_PID"
    log "boot-stub liveness server stopped, port ${PORT:-5000} released"
  fi
  STUB_PID=''
}

# Log once when the application reports ready. This is observation only: the
# cluster keeps running either way, and readiness is not a publication claim.
log_when_ready() {
  "$NODE_BIN" --input-type=module -e '
    const deadline = Date.now() + 900_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${process.env.PORT || 5000}/api/ready`, {signal: AbortSignal.timeout(1500)});
        const body = await response.json();
        if (response.status === 200 && body.status === "ok" && body.unifiedAwareness?.ready === true) {
          console.log("[start.sh] application ready (/api/ready ok, awareness ready); supervising");
          process.exit(0);
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    console.error("[start.sh] WARNING: application did not report ready within 15 minutes");
    process.exit(1);
  ' &
  SIDECAR_PIDS+=("$!")
}

main() {
  local root entry status

  root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  cd "$root" || fatal "cannot enter $root"

  if [[ ${1:-} == --skip-restore ]]; then
    SKIP_RESTORE=1
    NODE_BIN="${DEPLOY_NODE_BIN:?--skip-restore requires DEPLOY_NODE_BIN}"
  elif [[ -n ${1:-} ]]; then
    fatal "unknown argument: $1 (expected none or --skip-restore)"
  fi

  # Job control gives each background process its own group for stop_pids.
  set -m
  trap 'on_signal TERM 143' TERM
  trap 'on_signal INT 130' INT
  trap 'on_signal HUP 129' HUP
  trap on_exit EXIT

  if (( ! SKIP_RESTORE )); then
    # ── 1. Locate Node ───────────────────────────────────────────────────────
    find_node "$root" || exit 1
    export PATH="$(dirname "$NODE_BIN"):$PATH"
    log "node: $NODE_BIN ($("$NODE_BIN" --version))"

    # ── 2. Port contract ─────────────────────────────────────────────────────
    # Before the stub or any sidecar starts: a duplicate assignment is a
    # configuration failure, never something to work around. The contract
    # sets -euo pipefail, which this script does not use after sourcing.
    [[ -f dist/deployment/port-contract.sh ]] ||
      fatal 'dist/deployment/port-contract.sh is missing; rebuild runtime artifacts'
    # Not in an || list: that would disable the errexit the contract relies on
    # to abort the shell when validation fails.
    source dist/deployment/port-contract.sh
    set +e +u +o pipefail

    # ── 3. Liveness stub ─────────────────────────────────────────────────────
    # Binds the real port at once so the platform's health check gets a 200
    # while the capsules restore. Core Node modules only; it needs no
    # node_modules. The EXIT trap releases the port on any FATAL exit below.
    if [[ -f dist/deployment/boot-stub-server.mjs ]]; then
      PORT="${PORT:-5000}" "$NODE_BIN" dist/deployment/boot-stub-server.mjs &
      STUB_PID=$!
      log "boot-stub liveness server started (pid $STUB_PID) on port ${PORT:-5000}"
    else
      warn 'dist/deployment/boot-stub-server.mjs not found; health check fails until the real server binds'
    fi

    # Resolve the Nix-managed media tools only after the stub holds the port:
    # the first ffmpeg execution lazily loads it from the Nix store (11 s
    # measured), and that time must not be spent with the public port unbound.
    [[ -f dist/deployment/ffmpeg-path.sh ]] ||
      fatal 'packaged FFmpeg resolver is missing'
    source dist/deployment/ffmpeg-path.sh
    resolve_ffmpeg || fatal 'required FFmpeg/ffprobe tools are unavailable'
    log "media tools: ffmpeg=$FFMPEG_BIN ffprobe=$FFPROBE_PATH"

    # Cross-check against .replit's own [[ports]] table with the exact values
    # the application will see.
    [[ -f dist/deployment/check-port-contract.mjs ]] ||
      fatal 'compiled port-contract check missing'
    MAXBOOSTER_DEV_PORTS=0 "$NODE_BIN" dist/deployment/check-port-contract.mjs ||
      fatal 'production port contract check failed; aborting startup'

    # ── 4. Restore capsules ──────────────────────────────────────────────────
    restore_capsules
  fi

  # ── 5. Python, sidecars, port handoff ──────────────────────────────────────
  activate_python
  start_boosterstate
  start_legacy_ai_sidecar
  start_gateway
  release_stub

  # ── 6. Cluster ─────────────────────────────────────────────────────────────
  export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-8}"
  export TF_NUM_INTEROP_THREADS="${TF_NUM_INTEROP_THREADS:-2}"
  export TF_NUM_INTRAOP_THREADS="${TF_NUM_INTRAOP_THREADS:-2}"
  export NODE_ENV=production

  if [[ -f dist/cluster.mjs ]]; then
    entry=dist/cluster.mjs
  elif [[ -f dist/index.mjs ]]; then
    entry=dist/index.mjs
    log 'dist/cluster.mjs not found; using the single-process server'
  else
    fatal 'neither dist/cluster.mjs nor dist/index.mjs found; run npm run build first'
  fi

  log "starting node $entry"
  "$NODE_BIN" --max-old-space-size="${NODE_MAX_OLD_SPACE_SIZE:-4096}" "$entry" &
  CLUSTER_PID=$!
  log_when_ready

  wait "$CLUSTER_PID"
  status=$?
  stop_pids 5 "$CLUSTER_PID"   # sweep anything the cluster left in its group
  CLUSTER_PID=''
  log "$entry exited with status $status"
  exit "$status"
}

main "$@"
exit $?
