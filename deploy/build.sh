#!/usr/bin/env bash
# Build Max Booster for a Reserved VM.
#
# A straight line: install, compile, provision Python, verify. Every command
# must succeed (set -e) or the build stops. Nothing is packed, compressed or
# deleted, and there are no state files or phases.
#
# Deployment settings:  build = ["bash", "deploy/build.sh"]
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

step() { printf '\n==> %s\n' "$*"; }

for tool in node npm pnpm curl tar; do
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

step "Compile server, MaxCore API and client"
node deploy/compile.mjs

step "Provision the isolated Python runtime"
node script/lib/provisionPortablePython.mjs "$PWD"

step "Verify build output"
bash deploy/check-artifacts.sh

echo
echo "build: complete"
