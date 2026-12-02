#!/usr/bin/env bash
# Bootstrap the imported MaxCore workspace (external/maxcore) so the local
# supervisor can spawn it from a clean checkout. Idempotent and fast when
# everything is already installed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MAXCORE="$ROOT/external/maxcore"
API_SERVER="$MAXCORE/artifacts/api-server"
PY_SERVER="$MAXCORE/artifacts/ai-training-server"

if [ ! -d "$MAXCORE" ]; then
  echo "[bootstrap-maxcore] external/maxcore not present — nothing to do" >&2
  exit 1
fi

# 1. Node workspace deps. Replit's hoisted linker places workspace binaries
#    at the workspace root; isolated pnpm installs put them in the package.
node_workspace_ready() {
  [ -f "$MAXCORE/node_modules/.pnpm/lock.yaml" ] || return 1
  cmp -s "$MAXCORE/pnpm-lock.yaml" "$MAXCORE/node_modules/.pnpm/lock.yaml" || return 1
  [ -x "$API_SERVER/node_modules/.bin/tsx" ] ||
    [ -x "$MAXCORE/node_modules/.bin/tsx" ] || return 1
  node - "$API_SERVER/package.json" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const manifestPath = path.resolve(process.argv[2]);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const fromApiServer = createRequire(manifestPath);
const required = [...Object.keys(manifest.dependencies ?? {}), "tsx", "esbuild"];
let missing = false;
for (const name of required) {
  try {
    fromApiServer.resolve(name);
  } catch {
    console.error(`[bootstrap-maxcore] Missing installed MaxCore dependency: ${name}`);
    missing = true;
  }
}
if (missing) process.exitCode = 1;
NODE
}

if ! node_workspace_ready; then
  echo "[bootstrap-maxcore] Installing MaxCore Node workspace (pnpm install)…"
  (cd "$MAXCORE" && pnpm install --prefer-offline)
  if ! node_workspace_ready; then
    echo "[bootstrap-maxcore] Node workspace did not pass installed-lock, binary, and dependency checks" >&2
    exit 1
  fi
else
  echo "[bootstrap-maxcore] Node workspace lock and runtime dependencies are ready"
fi

# 2. Python deps for the AI training server (installs into the shared venv)
if ! python3 -c "import fastapi, uvicorn" >/dev/null 2>&1; then
  echo "[bootstrap-maxcore] Installing MaxCore Python deps (uv sync)…"
  (cd "$PY_SERVER" && uv sync)
else
  echo "[bootstrap-maxcore] Python deps already installed"
fi

echo "[bootstrap-maxcore] Done"
