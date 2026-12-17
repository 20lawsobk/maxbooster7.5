#!/usr/bin/env bash
# Start Max Booster on a Reserved VM.
#
# Checks that the build output and required secrets exist, fills in every
# internal port and mode the app expects (nothing depends on the workspace
# .replit [env] section), then replaces itself with the cluster entry point so
# the platform's SIGTERM reaches node directly.
#
# Deployment settings:  run = ["bash", "deploy/start.sh"]
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() { echo "start: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node is not on PATH"
bash deploy/check-artifacts.sh || die "build output is incomplete; run deploy/build.sh first"

[[ -n ${SESSION_SECRET:-} ]] || die "SESSION_SECRET is not set"
[[ -n ${NEON_PRIMARY_URL:-}${NEON_DATABASE_URL:-}${DATABASE_URL:-} ]] ||
  die "no database URL: set NEON_PRIMARY_URL, NEON_DATABASE_URL or DATABASE_URL"

export NODE_ENV=production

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
)
for pair in "${defaults[@]}"; do
  name=${pair%%=*}
  [[ -n ${!name:-} ]] || export "$name=${pair#*=}"
done

exec node dist/cluster.mjs
