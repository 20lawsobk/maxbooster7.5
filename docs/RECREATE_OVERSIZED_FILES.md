# Recreate the oversized ignored files

This document gives the end-to-end steps to rebuild the files that are kept
out of git because of their size. It covers a fresh Linux x86_64 environment.
Run the steps from the repository root.

## 1. Scope

A clean checkout has 52,256 tracked files. The working tree also has 26,446
ignored files that are not in git:

| Path | Ignored paths | Size on disk | What it is |
| --- | ---: | ---: | --- |
| `python_runtime/` | 26,092 | 1.6 GiB | Portable CPython 3.12.13 plus 58 packages |
| `dist/` (ignored part) | 344 | part of 28 MiB | Server bundles, build contract, image asset, compressed assets |
| `boosterstate-data/` | 8 | 4 KiB | Empty WAL shard files made by the sidecar |
| `logs/` | 2 | 0 B | Empty log files made by the app |

These files are build output or runtime state. They are not source. A new
environment must make them again from the tracked source and lockfiles.

`node_modules/` is also ignored. It is absent in this workspace, so it is not
in the 26,446 count. `npm ci` recreates it. The build in section 4 needs it.

The MaxCore model file `ai_model/weights/model.pt` is ignored too. It is
absent in this tree, so the 26,446 count does not include it. A new
environment does not need it. Section 7 explains why.

GitHub rejects a single file over 100 MB. Several members of
`python_runtime/` are larger than that:

| File | Size |
| --- | ---: |
| `lib/python3.12/site-packages/torch/lib/libtorch_cpu.so` | 420 MiB |
| `lib/libpython3.12.so.1.0` | 209 MiB |
| `lib/python3.12/site-packages/llvmlite/binding/libllvmlite.so` | 171 MiB |
| `bin/python3.12` | 96 MiB |

Do not add these trees to git. The `.gitignore` rules keep them out. Check
the rules with:

```sh
git check-ignore -v python_runtime dist/index.mjs \
  boosterstate-data/shard-0.wal logs/audit.log

git ls-files --others --ignored --exclude-standard -z | tr -cd '\0' | wc -c
# 26446
```

## 2. Host requirements

Use a Linux x86_64 host with glibc. The portable Python build is linked
against glibc and does not run on musl (Alpine) hosts.

- Node.js 24.x. The current environment uses 24.22.1.
- npm 11.19.1. This is the `packageManager` value in `package.json`.
- `git`, `curl`, `tar`, `gzip`, `xz`, `flock`, `sha256sum`.
- About 4 GB of free disk during Python provisioning. The staging copy and
  the final runtime exist at the same time. The final runtime is 1.6 GiB.
- Network access to:
  - `github.com/astral-sh/python-build-standalone/releases` for CPython.
  - `pypi.org` and `files.pythonhosted.org` for packages.
  - `download.pytorch.org` for the CPU build of Torch.
  - `nodejs.org` only if you use `script/deployment/provision-node.sh`.
- A C toolchain is not needed when prebuilt npm binaries are available. If a
  native package has no prebuild, install `build-essential` and Python 3.

The provisioning scripts set `PIP_USER=0` themselves. Do not run pip with
`--user` against this runtime.

## 3. Recreate `python_runtime/`

### 3.1 What creates it

`script/lib/provisionPortablePython.mjs` does all of these steps:

1. Downloads
   `cpython-3.12.13+20260325-x86_64-unknown-linux-gnu-install_only.tar.gz`
   from `python-build-standalone`.
2. Checks that the archive has only paths below `python/` and has
   `python/bin/python3`.
3. Extracts it into a temporary `.python-runtime-stage-*` directory.
4. Runs `script/lib/installPortablePythonDependencies.py` with the staged
   interpreter.
5. Checks the result and swaps the staged directory to `python_runtime/`.

The dependency set is not a fixed list in the provisioning script. The
installer builds it from:

- `external/maxcore/artifacts/ai-training-server/pyproject.toml`:
  `[project].dependencies`, `[tool.uv].constraint-dependencies` and
  `[tool.uv].override-dependencies`.
- `server/services/diffusion/requirements.txt`.
- The `urllib3` security pin in the root `pyproject.toml`, checked against
  the locked version in `uv.lock`.

Torch goes to the CPU index. Every other package goes to the default index.
The install uses `--no-cache-dir`, `--no-input` and isolated mode (`-I`).

### 3.2 Command

```sh
node script/lib/provisionPortablePython.mjs "$PWD"
```

Use Node 24. The script uses only Node built-in modules and `curl`/`tar`.

If `python_runtime/` already exists and passes every check, the script
prints `Verified existing isolated Python 3.12.13 and locked runtime
dependencies` and makes no download. If it fails a check, the old tree stays
in place until the staged replacement passes.

### 3.3 Verify

```sh
./python_runtime/bin/python3 --version
# Python 3.12.13

./python_runtime/bin/python3 -I -m pip check
# No broken requirements found.

./python_runtime/bin/python3 -I -B \
  script/lib/verifyPortablePython.py "$PWD/python_runtime" --runtime
# Portable Python isolation verified: pip, numpy, PIL, scipy, fastapi,
# uvicorn, pydantic, psycopg2, librosa, sklearn, soundfile, torch, fsspec,
# urllib3

./python_runtime/bin/python3 -I -m pip list --format=freeze | wc -l
# 58

du -sh python_runtime
# 1.6G
```

The isolation check fails if any imported module comes from outside
`python_runtime/`, or if `fsspec` is below 2026.6.0 or `urllib3` is below
2.8.0.

The `pip check` step must print `No broken requirements found.` As of
2026-12-09 this workspace fails that step with `ModuleNotFoundError: No
module named 'pip._internal.operations.build'`. That error means the existing
`python_runtime/` is incomplete. The provisioning script also runs `pip
check`, detects the failure, and replaces the tree from a fresh staged
runtime. Do not accept a runtime until the command passes.

Important versions in the current runtime include Python 3.12.13,
`torch==2.15.0+cpu`, `numpy==2.5.5`, `scipy==1.18.1`, `librosa==1.0.1`,
`scikit-learn==1.9.1`, `fastapi==0.165.2` and `uvicorn==0.55.0`. The exact
set follows the lockfiles. Re-run the count after any dependency change.

### 3.4 Common failures

- `Can not perform a '--user' install`: a builder-level pip setting forced
  user-site mode. The installer sets `PIP_USER=0`. If you run pip by hand,
  set it too.
- Torch version mismatch or CUDA download: the installer must use
  `--index-url https://download.pytorch.org/whl/cpu`. Do not replace it with
  the default PyPI Torch.
- Download failure: the script retries twice with a 180-second limit. Check
  access to the GitHub release URL. A failed run keeps the old runtime.
- `python_runtime must be a real directory`: remove the symlink or file
  named `python_runtime`, then run the script again.

### 3.5 Optional capsule path

The publishing build can pack the runtime instead:

```sh
export DEPLOY_STATE_DIR="$(mktemp -d)"
command -v zstd   # required by the packer
bash build.sh --step packer
bash build.sh --step python
bash build.sh --step pack_python
ls -lh python_runtime.pdim python_runtime.manifest.json
```

Both output files are ignored by git. A fresh clone has no capsule. Do not
expect to restore one from the repository. To restore a capsule that you
already have:

```sh
node dist/pdim-restore.mjs
```

The restore uses the manifests next to the capsules and does nothing when
the target directory already exists.

### 3.6 Copy path

If the next host has the same x86_64/glibc platform and you cannot download,
copy the tree and then verify it:

```sh
rsync -a --delete old-env/python_runtime/ python_runtime/
./python_runtime/bin/python3 -I -B \
  script/lib/verifyPortablePython.py "$PWD/python_runtime" --runtime
```

A copy is a cache, not a rebuild. The verification above is mandatory.

## 4. Recreate `dist/`

### 4.1 What creates it

`npm run build` calls `scripts/build-production.mjs`, which locks the build
and runs `script/build.ts`. That build does these steps in order:

1. Records hashes of the source inputs.
2. Syncs subsystem dependencies.
3. Builds `external/maxcore/artifacts/api-server/dist/index.mjs`.
4. Runs the Vite frontend build into `dist/public/`.
5. Makes `.br` (Brotli quality 6) and `.gz` (gzip level 9) variants for
   `.js`, `.css`, `.svg`, `.html`, `.json`, `.txt`, `.xml` and
   `.webmanifest` assets.
6. Bundles the server, cluster, gateway, DNS, sizing and recovery entries.
7. Writes `dist/build-complete.json` with the hash of every output.

`npm run build` does not make `python_runtime/` and does not delete it. The
publishing-only branch is gated by `DEPLOY_PACK=1`.

### 4.2 Commands

```sh
npm ci --include=dev --no-audit --no-fund
npm run build
```

`npm run build` needs `flock` and `node_modules/.bin/tsx`. The build launcher
exits with code 73 if another build owns the same root.

If the build fails in `script/sync-subsystem-dependencies.sh` because the
MaxCore or PDIM workspaces are not installed, use the documented subsystem
install with pnpm 10.26.1:

```sh
SUBSYSTEM_INSTALL=1 bash script/sync-subsystem-dependencies.sh
```

Then run `npm run build` again. Do not delete lockfiles to get past this
check.

### 4.3 Clean output

For a fully consistent tree, start with no `dist/`:

```sh
rm -rf dist
npm run build
```

`rm -rf dist` also removes the tracked legacy files under `dist/`. A fresh
build writes current outputs, and `git status` will show those old tracked
files as deleted. That is expected for a rebuild environment. Do not commit
the generated tree. If you must keep the repository status clean, rebuild in
a separate clone or worktree.

If you build over an existing `dist/`, Vite and the precompressor can leave
old hashed files behind. They are ignored, but they make the directory
larger than a clean build and make old links stale.

### 4.4 Verify

Check the build contract. Every listed file must exist and match its SHA-256
hash:

```sh
node -e '
const fs = require("fs");
const crypto = require("crypto");
const contract = JSON.parse(fs.readFileSync("dist/build-complete.json", "utf8"));
let bad = 0;
for (const [file, expected] of Object.entries(contract.files)) {
  if (!fs.existsSync(file)) { console.log("missing " + file); bad++; continue; }
  const actual = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (actual !== expected) { console.log("changed " + file); bad++; }
}
console.log("contract_files=" + Object.keys(contract.files).length + " bad=" + bad);
if (bad) process.exit(1);
'
```

A correct fresh build prints `bad=0`.

Do not run this check on a partial tree and accept the result. As of
2026-12-09 this workspace reports `bad=114`: 113 files are missing (112
frontend asset paths plus `external/maxcore/artifacts/api-server/dist/index.mjs`),
and `dist/public/index.html` does not match its recorded hash. The fix is a
clean rebuild as above, not a copy of those files.

Check the ignored part of `dist/`:

```sh
git ls-files --others --ignored --exclude-standard dist | wc -l
# 344 in this tree

ls -l dist/index.mjs dist/cluster.mjs dist/build-complete.json \
  dist/public/logo.png
head -c 200 dist/build-complete.json
```

The four files above, plus 340 `.br`/`.gz` variants, are the 344 ignored
paths. The remaining files under `dist/` are tracked. `dist/public/logo.png`
is copied from `client/public/logo.png` by the Vite build.

### 4.5 Deployment build variant

The retained root publishing build runs the same compilation through `build.sh`.
It is not the currently configured Replit build, which uses
`deploy/build.sh`:

```sh
npm run deployment:build
```

Its `assets` phase removes the `.br` and `.gz` variants from `dist/public/`
after the contract is checked and rewrites the contract for the final asset
set. Do not copy a local development `dist/` into a publishing image as a
substitute for this build.

`bash build.sh --help` lists the internal task names. A bare `bash build.sh`
runs the full sequential pipeline and needs `DEPLOY_STATE_DIR`, `zstd`,
`nix-shell` or a portable Rust toolchain, and the deployment inputs.

## 5. Recreate `boosterstate-data/`

The sidecar creates this directory on first start. The files are WAL shards,
not build output. Their content is state, so it cannot be recreated from
source.

`bin/boosterstate` is tracked. Rebuild it only if it is missing or does not
run:

```sh
bash scripts/build-boosterstate.sh
```

That script needs `nix-shell`, or `BOOSTERSTATE_PORTABLE_RUST_DIR` set to a
verified portable Rust 1.93.1 directory. The build uses
`boosterstate/Cargo.lock` and writes `bin/boosterstate`.

Start the sidecar once to make the WAL files:

```sh
BOOSTERSTATE_PORT=9877 \
BOOSTERSTATE_DATA_DIR="$PWD/boosterstate-data" \
./bin/boosterstate > /tmp/boosterstate.log 2>&1 &
echo $! > /tmp/boosterstate.pid

for i in $(seq 1 50); do
  curl -fsS http://127.0.0.1:9877/health >/dev/null && break
  sleep 0.2
done

ls -l boosterstate-data
kill "$(cat /tmp/boosterstate.pid)"
```

The current tree has eight zero-byte files, `shard-0.wal` to `shard-7.wal`.
The sidecar makes one file for each configured shard. A new environment can
have a different shard count. Empty WAL files are normal at first start; the
sidecar fills them only when it writes data.

If old booster state matters, copy the whole directory from the old
environment before you start the sidecar. Do not make up WAL contents.

## 6. Recreate `logs/`

`logs/audit.log` and `logs/security.log` are made by the app's log setup on
start. They are empty until an event is logged. There is no build step for
them:

```sh
mkdir -p logs
touch logs/audit.log logs/security.log
```

Starting the app also makes them. Their contents are runtime history, not
source. If you need the old contents, copy them before you start a new
environment.

## 7. MaxCore model: no checkpoint is required

MaxCore is the AI engine. A new environment does not need the old model file.
The default serving mode makes and trains its own model.

### 7.1 Default mode: live awareness

`MAXCORE_SERVING_RELEASE` defaults to `live-awareness` (`server.py:777` and
`server.py:887`, and `.replit:32`). In that mode the server does not read
`model.pt`:

- `modelReleaseRequirements()` returns an empty list for this mode
  (`script/lib/modelRelease.ts`).
- `_init_live_awareness_model()` starts `LiveServingModel` and
  `LiveLearningLoop` (`server.py:806`). It does not call
  `prepare_checkpoint`.
- The trainer makes a small transformer when no certified public learning
  history exists ("Live learning and selection",
  `ai_model/training/LIVE_LEARNING.md`).

The service then does these steps:

1. Reads public observations from the awareness engine.
2. Trains one bounded candidate each interval. The default interval is
   900 seconds (`MAXCORE_LIVE_LEARNING_INTERVAL_SECONDS`).
3. Checks provenance, privacy, size limits and numerical evidence.
4. Loads the freshest eligible candidate.

The learned state is runtime data, not source. It lives under
`MAXCORE_MODEL_STATE_DIR`. The supervisor defaults it to `models` under
`MAXCORE_PRIVATE_STATE_DIR`, usually `~/.local/state/maxcore`
(`server/services/maxcoreLocalSupervisor.ts:453`). Keep this directory on
durable storage at the same absolute path. An empty directory is valid. The
engine fills it.

A new instance starts unready for generation, with serving status
`waiting_for_candidate`. It becomes ready only after a candidate passes the
checks. This is warm-up time, not a missing-file error.

### 7.2 Train a fresh model offline

`external/maxcore/artifacts/ai-training-server/scripts/build_and_train.py`
makes a new checkpoint from source. It does not copy the old weights and does
not need them:

```sh
cd external/maxcore/artifacts/ai-training-server
../../../../python_runtime/bin/python3 scripts/build_and_train.py
```

It does these steps:

- Loads `external/maxcore/training/boostsheet_samples.json` (454,378 bytes)
  and `external/maxcore/artifacts/api-server/training/curriculum_phase_1_social.json`
  (54,464 bytes). Both files are tracked and present.
- Makes 4,000 synthetic samples with `ai_model/training/synthetic.py`.
- Trains a BPE tokenizer with a 4,000-token vocabulary.
- Trains a `TransformerLM` on the CPU. The defaults are dim 512, 8 layers,
  8 heads and max length 1024. Set `AI_MODEL_DIM`, `AI_MODEL_LAYERS`,
  `AI_MODEL_HEADS` or `AI_MODEL_MAX_LEN` to change them.
- Writes `ai_model/weights/model.pt`.

The server's loader can read this checkpoint. The script compiles with
`python3 -m py_compile`. Full training was not run here, because the current
`python_runtime/` fails `pip check` (section 3.3) and system Python has no
Torch.

### 7.3 Limits of a new checkpoint

Do not use a new checkpoint to claim the legacy release. `legacy` mode checks
the exact pinned bytes in `ai_model/weights/model.release.json`:
109,368,185 bytes and SHA-256
`80c19ffc3ec155808f0a2a3ce5b75f09e203d336ebf3e076144dd6e970d3b419`.
`checkpoint_release.py` rejects a file with a different size or hash.
Put the imported file at `ai_model/weights/model.pt`, or set
`MAXCORE_CHECKPOINT_PATH` to an exact copy.

Use these rules:

- `live-awareness` (default): no model file. The engine trains its own.
- `legacy` (explicit): the exact pinned checkpoint only. Fetch it. Do not
train a substitute, and do not edit the manifest to match new weights.
- `reviewed-candidate`: a signed, reviewed candidate set. It is not a
  substitute for the legacy file.

A `model.pt` made by the training script is ignored by
`ai-training-server/.gitignore` (`ai_model/weights/*.pt`) and by the root
`/model.corrupt` rule. Do not commit it. If you make one, the ignored count in
section 1 becomes 26,447.

### 7.4 Verify the mode

```sh
grep -n "MAXCORE_SERVING_RELEASE" .replit
# 32:MAXCORE_SERVING_RELEASE = "live-awareness"

# With the MaxCore Python service running on its loopback port.
# The route needs the MaxCore admin key.
curl -fsS -H "X-Admin-Key: $MAXCORE_ADMIN_KEY" \
  http://127.0.0.1:9878/api/training/live/status | head -c 400
# {"mode":"live-awareness","model_loaded":false,...
```

The status must show `live-awareness`. The serving value is
`waiting_for_candidate` until a candidate passes, then the active release.
Generation must fail explicitly while no model is ready. It must not return
template output.

## 8. Full sequence for a new environment

```sh
git clone https://github.com/20lawsobk/maxbooster7.5.git
cd maxbooster7.5

node --version        # v24.x
npm --version         # 11.19.1

npm ci --include=dev --no-audit --no-fund

# 1.6 GiB Python runtime, 58 packages
node script/lib/provisionPortablePython.mjs "$PWD"

# dist: bundles, assets, compressed variants, build contract
npm run build

# MaxCore: no model download in the default live-awareness mode.
# Optional: train a fresh checkpoint with section 7.2.

# sidecar state and logs
BOOSTERSTATE_PORT=9877 \
BOOSTERSTATE_DATA_DIR="$PWD/boosterstate-data" \
./bin/boosterstate > /tmp/boosterstate.log 2>&1 &
echo $! > /tmp/boosterstate.pid
sleep 2
kill "$(cat /tmp/boosterstate.pid)"
mkdir -p logs
touch logs/audit.log logs/security.log
```

Then run the checks from sections 3.3 and 4.4. A new environment is ready
when:

- `python_runtime/bin/python3 --version` prints `Python 3.12.13`.
- The isolation check prints `Portable Python isolation verified`.
- `pip check` reports no broken requirements.
- The build contract check prints `bad=0`.
- `git ls-files --others --ignored --exclude-standard -z | tr -cd '\0' | wc -c`
  prints 26,446, or the count for the new dependency set. Add 1 if you made
  `model.pt`.
- MaxCore reports `live-awareness` and either `waiting_for_candidate` or an
  active release (section 7.4).
- `git status --porcelain` is empty, or shows only the expected `dist/`
  deletions from a clean-room rebuild.

## 9. Rules

- Never add `python_runtime/`, `dist/`, `boosterstate-data/` or `logs/` to
  git. They are build output or runtime state.
- Commit source, lockfiles and manifests only:
  `package-lock.json`, `uv.lock`, `boosterstate/Cargo.lock`,
  `external/maxcore/artifacts/ai-training-server/pyproject.toml`,
  `server/services/diffusion/requirements.txt` and the provisioning scripts.
- Do not put secrets in any recreated file.
- Do not weaken verification to make a rebuild pass. Fix the cause.
- A copied runtime is not proof. Run the isolation and hash checks.
