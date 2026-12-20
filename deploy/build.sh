#!/usr/bin/env bash
# Build Max Booster for a Reserved VM.
#
# A straight line: install, compile, provision, compress, verify. The canonical
# production builder packs runtime trees with the existing zstd capsule format.
# Its destructive cleanup is allowed only in the explicitly authorized,
# disposable publishing copy.
#
# Deployment settings supply DEPLOY_PACK=1, PUBLISH_PAYLOAD_CLEANUP=1 and
# PUBLISH_BUILD_ROOT="$(pwd -P)". This script refuses any other checkout.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT=$(pwd -P)
CURRENT_PHASE="preflight"
FAILURE_REPORTED=0

step() { printf '\n==> %s\n' "$*"; }
die() { echo "build: $*" >&2; exit 1; }

report_unexpected_exit() {
  local status=$?
  if (( status != 0 && FAILURE_REPORTED == 0 )); then
    printf 'build: exited during phase "%s" with status %s; no command-level failure was recorded\n' \
      "$CURRENT_PHASE" "$status" >&2
  fi
}

report_signal() {
  local signal=$1
  local status=$2
  FAILURE_REPORTED=1
  printf 'build: received %s during phase "%s"; signal origin is unavailable to this process\n' \
    "$signal" "$CURRENT_PHASE" >&2
  exit "$status"
}

run_step() {
  local description=$1
  shift
  CURRENT_PHASE=$description
  step "$description"
  if "$@"; then
    printf 'build: phase complete: %s\n' "$CURRENT_PHASE"
  else
    local status=$?
    FAILURE_REPORTED=1
    printf 'build: phase failed: %s (exit status %s)\n' "$CURRENT_PHASE" "$status" >&2
    return "$status"
  fi
}

install_subsystem() {
  local subsystem=$1
  (cd "$subsystem" && pnpm install --frozen-lockfile --prod=false --ignore-scripts)
}

# npm ci --ignore-scripts skips ffmpeg-static's postinstall binary download.
# Install and verify the bundled static ffmpeg binary before packing node_modules.
install_bundled_ffmpeg() {
  local installer="node_modules/ffmpeg-static/install.js"
  local binary="node_modules/ffmpeg-static/ffmpeg"
  if [[ ! -f $installer ]]; then
    return 0
  fi
  if [[ ! -x $binary ]]; then
    node "$installer"
  fi
  if [[ ! -x $binary ]]; then
    echo "build: bundled ffmpeg binary missing or not executable at $binary" >&2
    return 1
  fi
}

remove_capsule_cache() {
  if [[ -e .deployment-capsule-cache || -L .deployment-capsule-cache ]]; then
    rm -rf -- .deployment-capsule-cache
  fi
}

trap report_unexpected_exit EXIT
trap 'report_signal SIGTERM 143' TERM
trap 'report_signal SIGINT 130' INT

CURRENT_PHASE="publishing authorization"
[[ ${DEPLOY_PACK:-} == 1 &&
   ${PUBLISH_PAYLOAD_CLEANUP:-} == 1 &&
   ${PUBLISH_BUILD_ROOT:-} == "$ROOT" ]] ||
  die "refusing to compress or remove runtime trees without root-scoped disposable publishing authorization"
[[ ${PUBLISH_SHELL_PACKS_CAPSULES:-0} != 1 ]] ||
  die "the legacy shell packer owns capsule creation in this build context"

CURRENT_PHASE="required build tools"
for tool in node npm pnpm curl tar zstd flock; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "build: preflight failed: required tool '$tool' is not on PATH" >&2
    exit 1
  fi
done

# If a prior attempt packed files and then failed, restore the build inputs
# before npm ci or any application module is loaded.
run_step "Recover prior deployment pack" node script/lib/deploymentPackRecovery.mjs --recover "$ROOT"

CURRENT_PHASE="required source directories"
for source in client server shared src dns-node dns-os external/maxcore external/pdim; do
  if [[ ! -d $source ]]; then
    echo "build: preflight failed: source directory '$source' is missing from the build context" >&2
    exit 1
  fi
done

export CI=1

# --include=dev: vite, esbuild and tsx compile the app, even if the platform
# exports NODE_ENV=production during builds.
run_step "Install root dependencies" npm ci --include=dev --ignore-scripts --no-audit --no-fund
run_step "Install bundled ffmpeg binary" install_bundled_ffmpeg

for subsystem in external/maxcore external/pdim; do
  run_step "Install $subsystem dependencies" install_subsystem "$subsystem"
done

run_step "Compile assets and pack runtime" node deploy/compile.mjs

run_step "Verify compressed build output" bash deploy/check-artifacts.sh image

# The cache keeps a second copy of each capsule for same-container retries.
# Remove it only after the packaged artifacts pass their check, and only in the
# root-scoped publishing copy authorized above.
run_step "Remove duplicate capsule cache" remove_capsule_cache
run_step "Verify artifacts after cache cleanup" bash deploy/check-artifacts.sh image

echo
echo "build: complete"
