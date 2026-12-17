#!/usr/bin/env bash
# Publishing build: one linear pass, top to bottom. Run it only in the
# disposable publishing copy; after packing it deletes source, data and
# dependencies from the tree.
#
#   bash build.sh                 full build
#   bash build.sh --check         resolve and verify the toolchain, build nothing
#   bash build.sh --step NAME     run one step in place (tests and diagnosis)
#
# Steps run in the order listed in STEPS. Each step runs in its own process
# group, so a SIGTERM/SIGINT/SIGHUP to this script stops the running step and
# everything it started before the publishing lock is released.
set -Ee -o pipefail

BUILD_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly BUILD_ROOT
cd -- "$BUILD_ROOT"

STEPS=(
  node          # portable Node for the runtime
  cleanup       # purge disposable agent state
  diffusion     # copy Python diffusion services
  dependencies  # npm ci, compile, FFmpeg capability check
  rust          # boosterstate sidecar
  python        # portable Python runtime
  packer        # capsule tooling and restore helpers
  assets        # strict public-asset contract
  app_capsule   # optional deploy-capsule/ (DEPLOY_APP_CAPSULE=1)
  prune         # prod-only dependencies, security audits, strip
  pack_node
  pack_python
  pack_maxcore
  pack_pdim
  source        # pack and remove the source tree
  remainder     # pack everything else
  finalize      # verify capsules, filenames, image size
)

CURRENT_STEP=startup
STEP_PID=''
# Owned temporary directory outside the payload; removed on exit. Global
# because the EXIT trap runs after build_all has returned.
tools=''

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

require_file() {
  [[ -s "$1" ]] || fail "Required nonempty file missing: $1"
}

require_state_dir() {
  [[ -n ${DEPLOY_STATE_DIR:-} && -d $DEPLOY_STATE_DIR && -w $DEPLOY_STATE_DIR ]] ||
    fail 'DEPLOY_STATE_DIR must be an existing writable directory'
}

on_error() {
  local status="$1" line="$2"
  trap - ERR
  printf 'ERROR: build.sh step=%s line=%s exit=%s\n' "$CURRENT_STEP" "$line" "$status" >&2
  exit "$status"
}
trap 'on_error "$?" "$LINENO"' ERR

# ── Steps ────────────────────────────────────────────────────────────────────

step_node() {
  bash script/deployment/provision-node.sh
  echo "==> Build environment: node $(node --version), npm $(npm --version)"
}

step_cleanup() {
  echo '==> Purging disposable agent state'
  bash script/parallel-build-cleanup.sh "$PWD"
}

step_diffusion() {
  [[ -d server/services/diffusion ]] ||
    fail 'server/services/diffusion/ is required for production Python services'

  python3 script/lib/copy-diffusion-source.py \
    server/services/diffusion services/diffusion
}

step_dependencies() {
  require_state_dir

  local frontend=dist/public/index.html
  local server=dist/index.mjs
  local cluster=dist/cluster.mjs
  local artifact fast_path

  source script/deployment/ffmpeg-path.sh
  if ! resolve_ffmpeg || ! verify_ffmpeg_capabilities; then
    fail 'Configured FFmpeg lacks required production capabilities'
  fi

  # Both paths keep dev tools until capsule preparation finishes.
  if [[ ! -d client &&
        ! -d server &&
        -s "$frontend" &&
        -s "$server" &&
        -s "$cluster" ]]; then
    echo '==> Installing locked dependencies for prebuilt artifacts'
    npm ci --include=dev --no-audit --no-fund
    bash script/sync-subsystem-dependencies.sh
    fast_path=1
  else
    [[ -d client && -d server ]] ||
      fail 'Compilation requires both client/ and server/'

    echo '==> Installing locked dependencies and compiling current source'
    npm ci --include=dev --no-audit --no-fund
    PUBLISH_SHELL_PACKS_CAPSULES=1 npm run build
    fast_path=0
  fi

  for artifact in "$frontend" "$server" "$cluster"; do
    require_file "$artifact"
  done

  mkdir -p dist/deployment
  cp script/deployment/ffmpeg-path.sh dist/deployment/ffmpeg-path.sh
  printf '%s\n' "$fast_path" > "$DEPLOY_STATE_DIR/build-path"
}

step_rust() {
  echo '==> Compiling Rust sidecar'
  local cpus
  cpus=$(node --input-type=module -e \
    'import {deploymentTaskWorkerBudget} from "./script/deployment/capacity.mjs"; console.log(deploymentTaskWorkerBudget(process.env.DEPLOY_TASK_CPU || undefined));')

  CARGO_BUILD_JOBS="$cpus" GOMAXPROCS="$cpus" bash scripts/build-boosterstate.sh
  rm -rf boosterstate/target/
}

step_python() {
  node script/lib/provisionPortablePython.mjs "$PWD"
}

step_packer() {
  command -v zstd >/dev/null || fail 'zstd is required for publishing'

  echo '==> Preparing deployment capsule tooling'
  node_modules/.bin/esbuild script/publish-capsules.ts \
    --bundle \
    --platform=node \
    --target=node22 \
    --format=esm \
    --outfile=dist/publish-capsules.mjs

  echo "   Capsule format: $(node dist/publish-capsules.mjs format)"

  # Everything start.sh and the verify step need once source is packed away.
  mkdir -p dist/deployment
  cp script/deployment/capacity.mjs \
     script/deployment/restore-one.mjs \
     script/deployment/image-size-gate.sh \
     scripts/deployment/ports.replit \
     script/lib/verify-utf8-root.py \
     scripts/port-contract.sh \
     scripts/boot-stub-server.mjs \
     dist/deployment/

  if [[ -f runtime-data.manifest.json ]]; then
    cp runtime-data.manifest.json dist/deployment/runtime-data-backup.json

    node_modules/.bin/esbuild scripts/restore-runtime-data.mjs \
      --bundle \
      --packages=external \
      --platform=node \
      --target=node22 \
      --format=esm \
      --outfile=dist/deployment/restore-runtime-data.mjs

    node dist/deployment/restore-runtime-data.mjs --verify-backup
    printf 'required\n' > dist/deployment/runtime-data-required

    # Remove only after authenticated backup verification.
    rm -rf data uploads
  fi

  node_modules/.bin/esbuild scripts/check-port-contract.ts \
    --bundle \
    --platform=node \
    --format=esm \
    --outfile=dist/deployment/check-port-contract.mjs
}

step_assets() {
  echo '==> Finalizing public assets under the strict build contract'
  node script/deployment/finalize-public-assets.mjs
}

# deploy-capsule/ has no runtime consumer: start.sh and the application never
# read it. Publishing builds it only when DEPLOY_APP_CAPSULE=1; otherwise the
# skip is announced. A requested capsule that fails still fails the build.
app_capsule_enabled() {
  case "${DEPLOY_APP_CAPSULE:-0}" in
    1) return 0 ;;
    0) return 1 ;;
    *) fail "DEPLOY_APP_CAPSULE must be 0 or 1; received \"${DEPLOY_APP_CAPSULE}\"" ;;
  esac
}

step_app_capsule() {
  if ! app_capsule_enabled; then
    echo '==> App capsule SKIPPED: DEPLOY_APP_CAPSULE is not set to 1'
    echo '    Nothing reads deploy-capsule/ at runtime; set DEPLOY_APP_CAPSULE=1 to build it.'
    return 0
  fi

  require_file script/build-capsule.ts
  [[ -x node_modules/.bin/tsx ]] || fail 'tsx is required for app capsule preparation'

  node_modules/.bin/tsx script/build-capsule.ts \
    "${REPLIT_DEPLOYMENT_ID:-$(date -u +%Y%m%d%H%M%S)}"
}

strip_runtime_modules() {
  echo '==> Stripping runtime dependencies'

  rm -rf \
    node_modules/electron \
    node_modules/electron-builder \
    node_modules/app-builder-bin \
    node_modules/app-builder-lib \
    node_modules/builder-util \
    node_modules/builder-util-runtime \
    node_modules/electron-updater \
    node_modules/7zip-bin

  # Preserve tfjs-node/deps and tfjs-backend-webgl.
  rm -rf node_modules/@tensorflow/tfjs-node/dist/kernels

  if [[ -d node_modules/@tensorflow/tfjs/dist ]]; then
    find node_modules/@tensorflow/tfjs/dist -type f \
      \( -name 'tf.js' -o -name 'tf.min.js' \
         -o -name 'tf.es2017.js' -o -name 'tf.es2017.min.js' \
         -o -name 'tf.fesm.js' -o -name 'tf.fesm.min.js' \) \
      -delete
  fi

  local pkg
  for pkg in tfjs-core tfjs-layers tfjs-converter tfjs-backend-cpu tfjs-data; do
    if [[ -d "node_modules/@tensorflow/${pkg}/dist" ]]; then
      find "node_modules/@tensorflow/${pkg}/dist" -type f \
        \( -name '*.umd.js' -o -name '*.fesm.js' \
           -o -name '*.es2017.js' -o -name '*.min.js' \) \
        -delete
    fi
  done

  rm -rf \
    node_modules/@sentry/browser \
    node_modules/@sentry/vue \
    node_modules/@sentry/react \
    node_modules/@sentry-internal/browser-utils \
    node_modules/@sentry-internal/replay \
    node_modules/@sentry-internal/replay-canvas \
    node_modules/@sentry-internal/feedback
}

step_prune() {
  require_state_dir
  require_file dist/publish-capsules.mjs

  echo '==> Finalizing production dependencies'
  npm prune --omit=dev --no-audit --no-fund
  npm run security:audit
  npm run verify:dependency-security

  # Dependency-owned caches and metadata go after the audits and before the
  # node_modules capsule is created.
  rm -rf node_modules/.vite node_modules/.cache
  node script/lib/pruneRuntimeNodeModules.mjs "$PWD"
  strip_runtime_modules

  # The source step removes shared/; this file is restored afterwards.
  if [[ -f shared/social-platform-optimization.json ]]; then
    cp shared/social-platform-optimization.json \
      "$DEPLOY_STATE_DIR/social-platform-optimization.json"
  fi
}

pack_directory_capsule() {
  local dir="$1" capsule="$2" label="$3"
  [[ -d "$dir" ]] || fail "Required capsule input directory missing: $dir"

  echo "==> Packing $label"
  node dist/publish-capsules.mjs directory "$capsule" "$dir"
  require_file "$capsule"
  require_file "${capsule%.pdim}.manifest.json"
}

step_pack_node()    { pack_directory_capsule node_modules node_modules.pdim "Node dependencies"; }
step_pack_python()  { pack_directory_capsule python_runtime python_runtime.pdim "Python runtime"; }
step_pack_maxcore() { pack_directory_capsule external/maxcore external_maxcore.pdim "MaxCore"; }
step_pack_pdim()    { pack_directory_capsule external/pdim external_pdim.pdim "Pocket Dimension"; }

step_source() {
  require_state_dir

  local -a source_paths=()
  local path

  for path in \
    client server shared src script scripts electron \
    attached_assets docs migrations boosterstate; do
    if [[ -d "$path" ]]; then source_paths+=("$path"); fi
  done

  for path in \
    capacitor.config.ts vite.config.ts tailwind.config.ts postcss.config.js \
    drizzle.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json \
    components.json electron-builder.yml design_guidelines.md; do
    if [[ -f "$path" ]]; then source_paths+=("$path"); fi
  done

  (( ${#source_paths[@]} > 0 )) || fail 'No source inputs found for source capsule'

  echo '==> Packing source tree: source.pdim'
  node dist/publish-capsules.mjs paths source.pdim "${source_paths[@]}" \
    '--exclude=server/services/diffusion/**/advanced_memory' \
    '--exclude=server/services/diffusion/**/__pycache__' \
    '--exclude=server/services/diffusion/**/*.npz'

  require_file source.pdim
  require_file source.manifest.json
  node script/lib/finalize-source-manifest.mjs source.pdim source.manifest.json

  # Source and user data are removed only after archive/manifest validation.
  rm -rf -- "${source_paths[@]}"

  if [[ -s "$DEPLOY_STATE_DIR/social-platform-optimization.json" ]]; then
    mkdir -p shared
    cp "$DEPLOY_STATE_DIR/social-platform-optimization.json" \
      shared/social-platform-optimization.json
  fi

  echo '   Verified source capsule; removed archived source inputs.'
}

step_remainder() {
  [[ -s shared/social-platform-optimization.json ]] ||
    fail 'Required runtime social-awareness registry missing before capsule pack'

  echo '==> Packing application remainder for verified startup restoration'
  node dist/publish-capsules.mjs remainder app_remainder.pdim

  local capsule
  for capsule in app_remainder node_modules python_runtime external_maxcore external_pdim; do
    [[ -s "${capsule}.pdim" && -s "${capsule}.manifest.json" ]] ||
      fail "Required startup capsule or manifest missing: ${capsule}"
  done
}

step_finalize() {
  require_state_dir

  # Remove duplicate caches and paths excluded from the deployment payload.
  rm -rf .deployment-capsule-cache
  rm -rf maxbooster7.5 .pythonlibs hardware reports .pdim-scratch-*

  require_file dist/pdim-restore.mjs
  echo '==> Verifying deployment capsule manifests and checksums without restoring'
  node dist/pdim-restore.mjs --verify

  echo '==> Verifying UTF-8-safe filenames without deleting workspace data'
  python3 dist/deployment/verify-utf8-root.py "$PWD"

  bash dist/deployment/image-size-gate.sh .

  echo
  echo '==> Build image size gate passed; exact byte count is reported above.'
  if [[ "$(cat "$DEPLOY_STATE_DIR/build-path")" == 1 ]]; then
    echo '   Path: FAST (prebuilt artifacts, no Vite/esbuild compile)'
  else
    echo '   Path: SLOW (full npm run build + npm prune)'
  fi
  echo '==> Build complete. Capsules restore on first startup via start.sh'
}

# ── Runner ───────────────────────────────────────────────────────────────────

stop_step() {
  local pid="$STEP_PID" i
  [[ -n "$pid" ]] || return 0
  STEP_PID=''

  kill -TERM -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  for i in {1..50}; do
    kill -0 -- "-$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}

on_signal() {
  trap '' TERM INT HUP
  printf '==> Received %s during step %s; stopping it\n' "$1" "$CURRENT_STEP" >&2
  stop_step
  exit "$2"
}

run_step() {
  local name="$1" index="$2" total="$3" started=$SECONDS status=0

  declare -F "step_$name" >/dev/null || fail "Unknown build step: $name"
  CURRENT_STEP=$name
  printf '==> [%s/%s] %s\n' "$index" "$total" "$name"

  # A subshell keeps errexit active inside the step and gives it its own
  # process group (set -m) for on_signal to stop as a unit.
  ( "step_$name" ) &
  STEP_PID=$!
  wait "$STEP_PID" || status=$?
  STEP_PID=''

  (( status == 0 )) || fail "Step $name failed with exit status $status"
  printf '==> [%s/%s] %s finished in %ss\n' "$index" "$total" "$name" "$((SECONDS - started))"
}

# Installed once the publishing context exists. Global state and top-level
# functions, because the EXIT trap runs after build_all has returned.
cleanup() {
  local status=$?
  trap - EXIT
  stop_step
  if [[ -n $tools ]]; then
    rm -rf -- "$tools" || echo '[build] Tool cleanup failed' >&2
  fi
  exit "$status"
}

install_runner_traps() {
  trap cleanup EXIT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal INT 130' INT
  trap 'on_signal HUP 129' HUP
  set -m
}

run_steps() {
  local name index=0

  for name in "${STEPS[@]}"; do
    index=$((index + 1))
    run_step "$name" "$index" "${#STEPS[@]}"
  done
  echo "==> All ${#STEPS[@]} steps finished in ${SECONDS}s"
}

build_all() {
  local check_only="$1"

  require_file script/deployment/publishing-context.sh
  source script/deployment/publishing-context.sh
  source script/deployment/toolchain.sh
  prepare_publishing_context

  tools=$(mktemp -d /tmp/deployment-tools.XXXXXX)
  export DEPLOY_PROJECT_ROOT="$BUILD_ROOT" DEPLOY_BOOTSTRAP_DIR="$tools"
  export DEPLOY_STATE_DIR="$tools/state"
  mkdir -p "$DEPLOY_STATE_DIR"
  install_runner_traps

  isolate_publishing_caches
  prepare_toolchain

  bash -n "$BUILD_ROOT/build.sh"
  if app_capsule_enabled; then
    echo '==> App capsule requested (DEPLOY_APP_CAPSULE=1)'
  else
    echo '==> App capsule will be skipped (DEPLOY_APP_CAPSULE is not set to 1)'
  fi

  if [[ $check_only == 1 ]]; then
    echo '[build] Toolchain verified; build not executed'
    return 0
  fi

  run_steps
}

main() {
  case "${1:-}" in
    '')
      build_all 0
      ;;
    --check)
      (( $# == 1 )) || fail 'Usage: bash build.sh --check'
      build_all 1
      ;;
    --step)
      (( $# == 2 )) || fail 'Usage: bash build.sh --step NAME'
      CURRENT_STEP=$2
      declare -F "step_$2" >/dev/null || fail "Unknown build step: $2"
      SECONDS=0
      # Not in if/!/&&/||, which would disable errexit inside the step.
      "step_$2"
      printf '==> Step %s finished in %ss\n' "$2" "$SECONDS"
      ;;
    --help|-h)
      sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      ;;
    *)
      fail "Unknown argument: $1 (use --help)"
      ;;
  esac
}

# Sourcing build.sh (tests) defines the functions without running anything.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
