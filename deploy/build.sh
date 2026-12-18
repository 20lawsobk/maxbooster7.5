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

step() { printf '\n==> %s\n' "$*"; }
die() { echo "build: $*" >&2; exit 1; }

[[ ${DEPLOY_PACK:-} == 1 &&
   ${PUBLISH_PAYLOAD_CLEANUP:-} == 1 &&
   ${PUBLISH_BUILD_ROOT:-} == "$ROOT" ]] ||
  die "refusing to compress or remove runtime trees without root-scoped disposable publishing authorization"
[[ ${PUBLISH_SHELL_PACKS_CAPSULES:-0} != 1 ]] ||
  die "the legacy shell packer owns capsule creation in this build context"

for tool in node npm pnpm curl tar zstd flock; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "build: required tool '$tool' is not on PATH" >&2
    exit 1
  }
done

for source in client server shared src dns-node dns-os external/maxcore external/pdim; do
  [[ -d $source ]] || {
    echo "build: source directory '$source' is missing from the build context; the compile step needs it" >&2
    exit 1
  }
done

export CI=1

step "Install root dependencies (npm ci)"
# --include=dev: vite, esbuild and tsx compile the app, even if the platform
# exports NODE_ENV=production during builds.
npm ci --include=dev --ignore-scripts --no-audit --no-fund

for subsystem in external/maxcore external/pdim; do
  step "Install $subsystem dependencies (pnpm, frozen lockfile)"
  (cd "$subsystem" && pnpm install --frozen-lockfile --prod=false --ignore-scripts)
done

step "Compile assets and pack runtime with the production builder"
node deploy/compile.mjs

step "Verify compressed build output"
bash deploy/check-artifacts.sh image

# The cache keeps a second copy of each capsule for same-container retries.
# Remove it only after the packaged artifacts pass their check, and only in the
# root-scoped publishing copy authorized above.
if [[ -e .deployment-capsule-cache || -L .deployment-capsule-cache ]]; then
  rm -rf -- .deployment-capsule-cache
fi
bash deploy/check-artifacts.sh image

echo
echo "build: complete"
