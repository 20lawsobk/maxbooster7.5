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

# pnpm is the only accepted installer for this workspace, but not every host
# puts it on PATH. Corepack ships with Node and can run the pinned packageManager
# version without a global install; npx is the last resort. Resolve the runner
# once so the install step never fails on a missing `pnpm` shim alone.
resolve_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    PNPM=(pnpm)
  elif command -v corepack >/dev/null 2>&1; then
    PNPM=(corepack pnpm)
  elif command -v npx >/dev/null 2>&1; then
    PNPM=(npx --yes pnpm@10.26.1)
  else
    echo "[bootstrap-maxcore] pnpm, corepack and npx are all unavailable; cannot install the MaxCore workspace" >&2
    return 1
  fi
}
PNPM=()
resolve_pnpm || exit 1

# The application ships its own pinned Python runtime with the model deps.
# Use it for the dependency probe; the system python3 often has neither
# FastAPI nor torch and would trigger a needless (and large) uv sync.
PYTHON_BIN="$ROOT/python_runtime/bin/python3"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="$(command -v python3 || true)"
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
  echo "[bootstrap-maxcore] Installing MaxCore Node workspace (${PNPM[*]} install)…"
  (cd "$MAXCORE" && "${PNPM[@]}" install --prefer-offline)
  if ! node_workspace_ready; then
    echo "[bootstrap-maxcore] Node workspace did not pass installed-lock, binary, and dependency checks" >&2
    exit 1
  fi
else
  echo "[bootstrap-maxcore] Node workspace lock and runtime dependencies are ready"
fi

# 1b. Media binary. MaxCore's Python renderer spawns `ffmpeg` by name. A
#     lockfile install with lifecycle scripts disabled (or a CI image without
#     ffmpeg) leaves no binary, and every audio render then fails with ENOENT.
#     Install the bundled static build once; the supervisor also appends its
#     directory to the child PATH.
FFMPEG_STATIC="$ROOT/node_modules/ffmpeg-static/ffmpeg"
if [ ! -x "$FFMPEG_STATIC" ] && ! command -v ffmpeg >/dev/null 2>&1; then
  :
  if [ -f "$ROOT/node_modules/ffmpeg-static/install.js" ]; then
    echo "[bootstrap-maxcore] Downloading the bundled ffmpeg binary…"
    node "$ROOT/node_modules/ffmpeg-static/install.js" || {
      echo "[bootstrap-maxcore] ffmpeg download failed; audio rendering will be unavailable" >&2
      exit 1
    }
  else
    echo "[bootstrap-maxcore] ffmpeg is missing and ffmpeg-static is not installed" >&2
    exit 1
  fi
fi

# MaxCore also probes rendered media with ffprobe. ffmpeg-static ships only
# ffmpeg, so the separate static probe package must be present too.
FFPROBE_STATIC="$(node -e "try{process.stdout.write(require('ffprobe-static').path||'')}catch{}" 2>/dev/null || true)"
if { [ -z "$FFPROBE_STATIC" ] || [ ! -x "$FFPROBE_STATIC" ]; } && ! command -v ffprobe >/dev/null 2>&1; then
  echo "[bootstrap-maxcore] ffprobe is missing; install ffprobe-static or a system ffmpeg/ffprobe package" >&2
  exit 1
fi

# 2. Python deps for the AI training server (installs into the shared venv)
if [ -z "$PYTHON_BIN" ]; then
  echo "[bootstrap-maxcore] No Python interpreter found for the MaxCore model server" >&2
  exit 1
fi
if ! "$PYTHON_BIN" -c "import fastapi, uvicorn" >/dev/null 2>&1; then
  if command -v uv >/dev/null 2>&1; then
    echo "[bootstrap-maxcore] Installing MaxCore Python deps (uv sync)…"
    (cd "$PY_SERVER" && uv sync)
  else
    echo "[bootstrap-maxcore] $PYTHON_BIN is missing FastAPI/uvicorn and uv is unavailable; install the bundled python_runtime or uv" >&2
    exit 1
  fi
else
  echo "[bootstrap-maxcore] Python deps already installed ($PYTHON_BIN)"
fi

echo "[bootstrap-maxcore] Done"
