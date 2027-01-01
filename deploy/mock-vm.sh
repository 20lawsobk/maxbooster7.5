#!/usr/bin/env bash
# Mock Replit Reserved VM for Max Booster.
#
#   deploy/mock-vm.sh image         export the source, run deploy/build.sh in a clean
#                                   "build container", gate the image size
#   deploy/mock-vm.sh run           boot the built image with deploy/start.sh as a
#                                   deployment, probe it, then SIGTERM it
#   deploy/mock-vm.sh run-isolated  boot the built image against a disposable local
#                                   PostgreSQL fixture (Drizzle + Fabric 0096 + dns_os)
#   deploy/mock-vm.sh all           image, then run
#   deploy/mock-vm.sh clean         delete the mock's files
#
# How it imitates a deployment (unprivileged Linux namespaces, no Docker):
#   - The image is a fresh copy of the source (git-tracked plus untracked,
#     non-ignored files, minus deploy/image-ignore.txt). Nothing built in the
#     dev workspace is reused.
#   - It is mounted at /home/runner/workspace with an empty $HOME and /tmp and
#     runs as uid 1000, with a PID namespace that kills strays on exit.
#   - The environment is the workspace's (secrets included) minus everything
#     the dev workspace adds: .replit [env], NODE_ENV, PORT, dev domains and
#     workspace-local PATH entries. Run mode adds REPLIT_DEPLOYMENT=1.
#   - Checked on boot: first 200 from / within MOCK_VM_LIVENESS_SECONDS and
#     answered in under 5 s, /api/ready 200, no unbound-port gap over 5 s, a soak,
#     SIGTERM exit status, stray processes, OOM kills.
#
# Not imitated: a /tmp that takes no files. The real Reserved VM answered
# "Permission denied" there on 2027-01-01 (deploy/start.sh now picks a folder
# that does, and tests/deploy-mock.test.mjs stages that machine). Nor the
# CPU/memory limits (this sandbox's own 4 CPU / 8 GiB apply,
# not the 16 vCPU / 64 GiB target), Replit's image layering and source
# filtering, the real network edge and health checker, and the deployment PATH
# (the sandbox's Nix packages are visible). The mock uses the live databases
# and provider secrets, exactly as the dev workflow does.
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
REPO=$(dirname "$(dirname "$SELF")")
MOCK=${MOCK_VM_DIR:-$REPO/.mock-vm}
VM_WORKDIR=/home/runner/workspace

IMAGE_LIMIT_BYTES=${MOCK_VM_IMAGE_LIMIT_BYTES:-8589934592}  # Reserved VM image limit: 8 GiB
LIVENESS_SECONDS=${MOCK_VM_LIVENESS_SECONDS:-180}
READY_SECONDS=${MOCK_VM_READY_SECONDS:-900}
SOAK_SECONDS=${MOCK_VM_SOAK_SECONDS:-30}
TERM_SECONDS=${MOCK_VM_TERM_SECONDS:-30}
STRAY_GRACE_SECONDS=${MOCK_VM_STRAY_GRACE_SECONDS:-15}
FIRST_RESPONSE_LIMIT=5   # Replit documents a ~5 s homepage response limit

die() { echo "mock-vm: $*" >&2; exit 1; }

# ── host side ────────────────────────────────────────────────────────────────

# Variables the dev workspace sets that a deployment would not inherit.
dev_only_env() {
  [[ -f $REPO/.replit ]] || { echo "mock-vm: $REPO/.replit not found" >&2; return 1; }
  awk '/^\[env\]/{f=1;next} /^\[/{f=0} f && /^[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/ {sub(/[[:space:]]*=.*/,""); print}' \
    "$REPO/.replit" || return 1
  printf '%s\n' NODE_ENV PORT HOME TMPDIR XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME \
    npm_config_prefix REPLIT_DOMAINS REPLIT_DEV_DOMAIN REPLIT_EXPO_DEV_DOMAIN \
    REPLIT_ENVIRONMENT REPLIT_DEPLOYMENT REPLIT_DEPLOYMENT_URL
}

# Run a command inside the mock VM. Mode "build" or "run" selects the extra env.
in_vm() {
  MOCK_VM_MODE=$1 unshare --user --map-root-user --mount --pid --fork --kill-child \
    -- bash "$SELF" _enter "${@:2}"
}

# Runs as namespace root: assemble the filesystem, then drop to uid 1000.
enter() {
  # Read the dev-only variable names while the dev workspace is still visible.
  local dev_vars
  dev_vars=$(dev_only_env)
  # Stage the three directories on a tiny tmpfs first: once /home/runner is
  # replaced, the dev workspace paths that hold them are no longer reachable.
  mount -t tmpfs -o size=1m tmpfs /srv
  mkdir /srv/image /srv/home /srv/tmp
  mount --bind "$MOCK/image" /srv/image
  mount --bind "$MOCK/home" /srv/home
  mount --bind "$MOCK/tmp" /srv/tmp
  mount --bind /srv/tmp /tmp
  mount --bind /srv/home /home/runner          # hides the dev home and workspace
  mkdir -p "$VM_WORKDIR"
  mount --bind /srv/image "$VM_WORKDIR"

  local unset_args=() key
  while IFS= read -r key; do unset_args+=(-u "$key"); done <<<"$dev_vars"
  local vm_path
  vm_path=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/home/runner' | paste -sd: -)
  local extra=()
  if [[ $MOCK_VM_MODE == run ]]; then
    extra+=(REPLIT_DEPLOYMENT=1)
    [[ -z ${MOCK_VM_PORT:-} ]] || extra+=("PORT=$MOCK_VM_PORT")
    [[ -z ${MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED:-} ]] ||
      extra+=("MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED=$MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED")
    [[ -z ${MOCK_VM_OFFLINE:-} ]] || extra+=("MOCK_VM_OFFLINE=$MOCK_VM_OFFLINE")
  elif [[ $MOCK_VM_MODE == build ]]; then
    # The image is a disposable copy, so it may run the guarded destructive
    # capsule step without touching the editor checkout.
    extra+=(DEPLOY_PACK=1 PUBLISH_PAYLOAD_CLEANUP=1 "PUBLISH_BUILD_ROOT=$VM_WORKDIR")
  fi
  cd "$VM_WORKDIR"
  exec unshare --user --map-user=1000 --map-group=1000 -- \
    env "${unset_args[@]}" HOME=/home/runner TMPDIR=/tmp PATH="$vm_path" "${extra[@]}" "$@"
}

preflight() {
  local tool
  for tool in unshare git tar curl node du awk grep sed; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool '$tool' is not on PATH"
  done
  unshare --user --map-root-user --mount --pid --fork true 2>/dev/null ||
    die "this host does not allow unprivileged user/mount/PID namespaces"
}

human() { awk -v b="$1" 'BEGIN{printf "%.2f GiB", b/1073741824}'; }

# Source files for the image: tracked plus untracked-not-ignored, minus the
# prefixes in deploy/image-ignore.txt. NUL-separated on stdout.
source_files() {
  local excludes=$MOCK/excludes.regex
  grep -v '^#' "$REPO/deploy/image-ignore.txt" | grep -v '^$' |
    sed -e 's/[].[\*^$]/\\&/g' -e 's/^/^/' >"$excludes"
  (cd "$REPO" && git ls-files -z --cached --others --exclude-standard) | grep -zv -f "$excludes"
}

cmd_image() {
  preflight
  rm -rf "$MOCK/image" "$MOCK/home" "$MOCK/tmp"
  mkdir -p "$MOCK/image" "$MOCK/home" "$MOCK/tmp"

  echo "mock-vm: exporting source (tracked and untracked, non-ignored files, minus deploy/image-ignore.txt)"
  source_files | tar -C "$REPO" --null --no-recursion -T - -cf - | tar -C "$MOCK/image" -xf -

  echo "mock-vm: running deploy/build.sh in a clean build container"
  in_vm build bash "$VM_WORKDIR/deploy/build.sh"

  local bytes
  bytes=$(du -sb --apparent-size "$MOCK/image" | awk '{print $1}')
  echo "mock-vm: image is $(human "$bytes") (limit $(human "$IMAGE_LIMIT_BYTES"), workspace files only)"
  du -sb --apparent-size "$MOCK"/image/* "$MOCK"/image/.[!.]* | sort -rn |
    awk -v prefix="$MOCK/image/" 'NR <= 6 { sub(prefix, "", $2); printf "  %10.1f MiB  %s\n", $1 / 1048576, $2 }'
  image_size_gate "$bytes"
}

# image_size_gate <bytes>: stop unless the image fits the Reserved VM limit.
image_size_gate() {
  if (( $1 > IMAGE_LIMIT_BYTES )); then
    die "FAIL image exceeds the $(human "$IMAGE_LIMIT_BYTES") limit"
  fi
  echo "mock-vm: image size gate PASS"
}

# Boot a disposable local PostgreSQL instance with its Unix socket under
# /dev/shm (which stays visible inside the mock's mount namespace), push the
# Drizzle schema baseline, apply Fabric migration 0096, and migrate dns_os.
bootstrap_isolated_pg() {
  local pg_dir=$1
  local tool
  for tool in initdb pg_ctl psql; do
    command -v "$tool" >/dev/null 2>&1 || die "isolated fixture requires '$tool' on PATH"
  done
  mkdir -p "$pg_dir/data" "$pg_dir/socket"
  initdb -D "$pg_dir/data" -U mockvm --auth=trust --no-locale --encoding=UTF8 >"$pg_dir/initdb.log" 2>&1
  pg_ctl -D "$pg_dir/data" -l "$pg_dir/postgres.log" \
    -o "-h '' -k $pg_dir/socket -c shared_buffers=32MB -c max_connections=64" -w start >"$pg_dir/pg_ctl.log" 2>&1
  local db_url="postgresql://mockvm@/postgres?host=$pg_dir/socket"
  echo "mock-vm: initializing isolated PostgreSQL schema (Drizzle + Fabric 0096 + dns_os)"
  (
    cd "$REPO"
    DATABASE_URL="$db_url" NEON_PRIMARY_URL="$db_url" NEON_DATABASE_URL="$db_url" \
      node node_modules/drizzle-kit/bin.cjs push --force >"$pg_dir/drizzle.log" 2>&1
    psql "$db_url" -v ON_ERROR_STOP=1 \
      -f "$REPO/migrations/0096_fabric_deletion_journals.sql" >"$pg_dir/fabric-0096.log" 2>&1
    DATABASE_URL="$db_url" NEON_PRIMARY_URL="$db_url" NEON_DATABASE_URL="$db_url" \
      node "$REPO/scripts/migrate-dns-api-schema.mjs" >"$pg_dir/dns-api-migrate.log" 2>&1
  )
}

cmd_run_isolated() {
  preflight
  [[ -f $MOCK/image/deploy/start.sh ]] || die "no built image; run: deploy/mock-vm.sh image"
  local pg_dir
  pg_dir=$(mktemp -d /dev/shm/mock-vm-pg.XXXXXX)
  local status=0
  cleanup_isolated_pg() {
    if [[ -d $pg_dir/data ]]; then
      if pg_ctl -D "$pg_dir/data" status >/dev/null 2>&1; then
        pg_ctl -D "$pg_dir/data" -m immediate -w stop >/dev/null 2>&1
      fi
    fi
    rm -rf "$pg_dir"
  }
  trap cleanup_isolated_pg EXIT
  bootstrap_isolated_pg "$pg_dir"
  local db_url="postgresql://mockvm@/postgres?host=$pg_dir/socket"
  local allow_awareness=${MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED:-1}
  if DATABASE_URL="$db_url" NEON_PRIMARY_URL="$db_url" NEON_DATABASE_URL="$db_url" \
     SESSION_SECRET="${SESSION_SECRET:-mock-vm-isolated-session-secret-not-for-production}" \
     MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED="$allow_awareness" \
     cmd_run; then
    status=0
  else
    status=$?
  fi
  cleanup_isolated_pg
  trap - EXIT
  return "$status"
}

cmd_run() {
  if [[ ${MOCK_VM_ISOLATED_PG:-0} == 1 ]]; then
    MOCK_VM_ISOLATED_PG=0 cmd_run_isolated
    return $?
  fi
  preflight
  [[ -f $MOCK/image/deploy/start.sh ]] || die "no built image; run: deploy/mock-vm.sh image"
  # Boot the current deploy/ scripts against the built image.
  rm -rf "$MOCK/image/deploy" && cp -a "$REPO/deploy" "$MOCK/image/deploy"
  rm -rf "$MOCK/home" "$MOCK/tmp"
  mkdir -p "$MOCK/home" "$MOCK/tmp"
  in_vm run bash "$VM_WORKDIR/deploy/mock-vm.sh" _drive
  echo "mock-vm: application log kept at $MOCK/tmp/app.log"
}

# ── inside the VM (uid 1000, PID 1) ──────────────────────────────────────────

PASS=0
FAILS=0
check() {  # check <PASS|FAIL> <message>
  if [[ $1 == PASS ]]; then PASS=$((PASS + 1)); else FAILS=$((FAILS + 1)); fi
  printf '%-5s %s\n' "$1" "$2"
}

# probe <url> <body-file> [max-seconds]: prints "<http-code> <seconds>"; code 000
# = no answer within max-seconds (default 5).
probe() {
  local out
  if out=$(curl -s -o "$2" -m "${3:-5}" -w '%{http_code} %{time_total}' "$1"); then
    echo "$out"
  else
    echo "000 0"
  fi
}

# cgroup_value <file> <key>: value of a "key value" line, or empty.
cgroup_value() { awk -v k="$2" '$1 == k { print $2 }' "$1"; }

# busy_ports <port>...: the listed ports that something on this host already
# holds (listening TCP or bound UDP). The mock shares the sandbox's network
# namespace, so a leftover dev process would otherwise answer for the app.
busy_ports() {
  node -e '
    const fs = require("fs");
    const want = new Set(process.argv.slice(1).map(Number));
    const busy = new Set();
    for (const [file, listenOnly] of [["tcp", true], ["tcp6", true], ["udp", false], ["udp6", false]]) {
      let text;
      try { text = fs.readFileSync(`/proc/net/${file}`, "utf8"); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      for (const line of text.split("\n").slice(1)) {
        const field = line.trim().split(/\s+/);
        if (field.length < 4 || (listenOnly && field[3] !== "0A")) continue;
        const port = parseInt(field[1].split(":")[1], 16);
        if (want.has(port)) busy.add(port);
      }
    }
    console.log([...busy].sort((a, b) => a - b).join(" "));
  ' "$@"
}

tail_log() {
  echo "---- last application log lines ----"
  tail -n 25 /tmp/app.log
  echo "------------------------------------"
}

kill_app() { if kill -0 "$1" 2>/dev/null; then kill -KILL "$1"; fi; }

# One line describing the unhealthy subsystems in a /api/ready body.
summarize() {
  node -e '
    try {
      const b = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const bad = (b.subsystems || []).filter((s) => s.status !== "ok").map((s) => `${s.name}=${s.status}`);
      const parts = [`status=${b.status}`];
      if (b.coreServing && typeof b.coreServing.ready === "boolean") {
        parts.push(`coreServing=${b.coreServing.ready}`);
      }
      if (b.externalAwareness && typeof b.externalAwareness.ready === "boolean") {
        parts.push(`externalAwareness=${b.externalAwareness.ready}`);
      }
      if (bad.length) parts.push(`[${bad.join(", ")}]`);
      console.log(parts.join(" "));
    } catch { console.log("unreadable body"); }' "$1"
}

# Exit 0 iff /api/ready reports core serving healthy and only optional external
# awareness degraded (used in offline/isolated rehearsals).
is_core_ready_external_awareness_only() {
  node -e '
    try {
      const b = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      process.exit(
        b.coreServing?.ready === true &&
        b.externalAwareness?.degradedOnly === true ? 0 : 1
      );
    } catch { process.exit(1); }' "$1"
}

drive() {
  cd "$VM_WORKDIR"
  local port=${PORT:-5000} base app code seconds body=/tmp/probe.body
  local marker="mockvm-$$-$RANDOM"
  base=http://127.0.0.1:$port

  # Every port start.sh assigns, plus the two optional sidecar ports (8008, 9880)
  # that this deployment does not start, so nothing else can answer for them.
  local ports=(8008 9880) pair name busy
  while IFS= read -r pair; do
    name=${pair%%=*}
    ports+=("${!name:-${pair#*=}}")
  done < <(grep -oE '^  [A-Z_]*PORT=[0-9]+' deploy/start.sh | tr -d ' ')
  busy=$(busy_ports "${ports[@]}")
  if [[ -n $busy ]]; then
    check FAIL "ports already in use on this host: $busy (stop the dev app and any leftover processes first)"
    return 1
  fi

  local oom_before
  oom_before=$(cgroup_value /sys/fs/cgroup/memory.events oom_kill)
  echo "== booting: REPLIT_DEPLOYMENT=$REPLIT_DEPLOYMENT, uid $(id -u), node $(command -v node)"
  # This rehearsal has no App Storage, so it keeps its data on its own disk.
  MOCK_VM_APP=$marker PDIM_PERSISTENCE=disk bash deploy/start.sh >/tmp/app.log 2>&1 &
  app=$!
  local t0=$SECONDS

  # 1. Liveness: first 200 on / within the timeout, answered in under 5 s.
  local first_ok=-1
  while (( SECONDS - t0 < LIVENESS_SECONDS )); do
    if ! kill -0 "$app" 2>/dev/null; then
      wait "$app" && code=0 || code=$?
      check FAIL "start.sh exited with status $code before serving"
      tail_log
      return 1
    fi
    # A longer timeout than the response limit, so a slow first 200 is seen and
    # fails the response-time check below instead of being retried as "no answer".
    read -r code seconds < <(probe "$base/" "$body" 30)
    if [[ $code == 200 ]]; then
      first_ok=$((SECONDS - t0))
      break
    fi
    sleep 0.5
  done
  if (( first_ok < 0 )); then
    check FAIL "no 200 from / within ${LIVENESS_SECONDS}s"
    tail_log
    kill_app "$app"
    return 1
  fi
  if awk -v s="$seconds" -v l="$FIRST_RESPONSE_LIMIT" 'BEGIN { exit !(s < l) }'; then
    check PASS "liveness: first 200 from / came ${first_ok}s after start, answered in ${seconds}s"
  else
    check FAIL "liveness: the first 200 from / took ${seconds}s to answer (limit ${FIRST_RESPONSE_LIMIT}s)"
  fi

  # 2. Readiness, watching for the primary releasing the port before workers bind.
  local ready=-1 ready_mode="" ready_code=000 ready_body=/tmp/ready.body mem_max=0 mem
  local allow_awareness_degraded=0
  if [[ ${MOCK_VM_ALLOW_EXTERNAL_AWARENESS_DEGRADED:-0} == 1 || ${MOCK_VM_OFFLINE:-0} == 1 ]]; then
    allow_awareness_degraded=1
  fi
  local max_gap=0 gap_start=-1
  while (( SECONDS - t0 < READY_SECONDS )); do
    if ! kill -0 "$app" 2>/dev/null; then
      wait "$app" && code=0 || code=$?
      check FAIL "app exited with status $code while waiting for /api/ready"
      tail_log
      return 1
    fi
    read -r code seconds < <(probe "$base/" "$body")
    if [[ $code == 200 ]]; then
      if (( gap_start >= 0 )); then
        if (( SECONDS - gap_start > max_gap )); then max_gap=$((SECONDS - gap_start)); fi
        gap_start=-1
      fi
    elif (( gap_start < 0 )); then
      gap_start=$SECONDS
    fi
    read -r ready_code seconds < <(probe "$base/api/ready" "$ready_body")
    mem=$(cgroup_value /sys/fs/cgroup/memory.stat anon)
    if (( mem > mem_max )); then mem_max=$mem; fi
    if [[ $ready_code == 200 ]]; then
      ready=$((SECONDS - t0))
      ready_mode="full"
      break
    fi
    if (( allow_awareness_degraded == 1 )) && [[ $ready_code == 503 ]] &&
       is_core_ready_external_awareness_only "$ready_body"; then
      ready=$((SECONDS - t0))
      ready_mode="core-only"
      break
    fi
    sleep 2
  done
  if (( gap_start >= 0 && SECONDS - gap_start > max_gap )); then max_gap=$((SECONDS - gap_start)); fi
  if (( ready >= 0 )); then
    if [[ $ready_mode == full ]]; then
      check PASS "readiness: /api/ready 200 after ${ready}s"
    else
      check PASS "readiness: core serving ready after ${ready}s (/api/ready 503 due only to optional external awareness degradation)"
    fi
  else
    check FAIL "readiness: /api/ready still $ready_code after ${READY_SECONDS}s: $(summarize "$ready_body")"
    tail_log
  fi
  if (( max_gap <= FIRST_RESPONSE_LIMIT )); then
    check PASS "port continuity: longest outage of / after the first 200 was ${max_gap}s"
  else
    check FAIL "port continuity: / was unreachable for ${max_gap}s after the first 200"
  fi

  # 3. Soak: the process stays up and keeps answering.
  local soak_ok=1 soak_end=$((SECONDS + SOAK_SECONDS))
  while (( SECONDS < soak_end )); do
    if ! kill -0 "$app" 2>/dev/null; then soak_ok=0; break; fi
    read -r code seconds < <(probe "$base/" "$body")
    if [[ $code != 200 ]]; then soak_ok=0; fi
    sleep 2
  done
  if (( soak_ok == 1 )); then
    check PASS "soak: stayed up and answering for ${SOAK_SECONDS}s"
  else
    check FAIL "soak: the app stopped answering during the ${SOAK_SECONDS}s soak"
  fi

  # 4. SIGTERM: exit by itself, with status 0, inside the grace period.
  local t_term=$SECONDS status=0
  if kill -0 "$app" 2>/dev/null; then kill -TERM "$app"; fi
  while (( SECONDS - t_term < TERM_SECONDS )); do
    if ! kill -0 "$app" 2>/dev/null; then break; fi
    sleep 0.25
  done
  if kill -0 "$app" 2>/dev/null; then
    kill_app "$app"
    check FAIL "SIGTERM: still running after ${TERM_SECONDS}s"
  else
    wait "$app" && status=0 || status=$?
    if (( status == 0 )); then
      check PASS "SIGTERM: exited 0 after $((SECONDS - t_term))s"
    else
      check FAIL "SIGTERM: exited with status $status after $((SECONDS - t_term))s"
    fi
  fi

  # 5. Nothing the app started may outlive it, except the boosterstate sidecar.
  # server/cluster.ts spawns that binary detached and unreferenced and reuses a
  # running one on the next start (pgrep "already running"), so it outlives the
  # cluster on purpose; on a real VM the platform removes it with the container.
  # It is reported as a NOTE. Any other survivor gets STRAY_GRACE_SECONDS to
  # finish exiting, then fails the check.
  local sidecar="$VM_WORKDIR/bin/boosterstate"
  local strays=() sidecars=() environ pid cmd waited=0
  while :; do
    strays=()
    sidecars=()
    for environ in /proc/[0-9]*/environ; do
      if grep -aq "MOCK_VM_APP=$marker" "$environ" 2>/dev/null; then
        pid=${environ#/proc/}
        pid=${pid%/environ}
        # A process can exit between the match and this read: it is gone, not a stray.
        if ! cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | sed 's/ *$//'); then continue; fi
        if [[ $cmd == "$sidecar" ]]; then sidecars+=("$pid"); else strays+=("pid $pid: ${cmd:0:160}"); fi
      fi
    done
    if (( ${#strays[@]} == 0 || waited >= STRAY_GRACE_SECONDS )); then break; fi
    sleep 1
    waited=$((waited + 1))
  done
  if (( ${#strays[@]} == 0 )); then
    check PASS "shutdown: no stray processes (all gone ${waited}s after the app exited)"
  else
    check FAIL "shutdown: ${#strays[@]} process(es) still running ${STRAY_GRACE_SECONDS}s after the app exited:"
    printf '        %s\n' "${strays[@]}"
  fi
  if (( ${#sidecars[@]} > 0 )); then
    echo "NOTE  shutdown: boosterstate sidecar (pid ${sidecars[*]}) outlived the app, as cluster.ts designs it; the mock removes it when the VM exits"
  fi

  # 6. Memory pressure.
  local oom_after
  oom_after=$(cgroup_value /sys/fs/cgroup/memory.events oom_kill)
  if (( oom_after == oom_before )); then
    check PASS "memory: no OOM kills (largest sampled anon memory, whole sandbox: $((mem_max / 1048576)) MiB)"
  else
    check FAIL "memory: $((oom_after - oom_before)) OOM kill(s) during the run"
  fi

  echo "== $PASS passed, $FAILS failed"
  (( FAILS == 0 ))
}

case ${1:-} in
  image) cmd_image ;;
  run) cmd_run ;;
  run-isolated) cmd_run_isolated ;;
  all) cmd_image; cmd_run ;;
  clean) rm -rf "$MOCK" ;;
  _enter) shift; enter "$@" ;;
  _drive) drive ;;
  *) sed -n '2,12p' "$SELF" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
