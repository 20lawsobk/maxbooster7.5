# Max Booster deployment scripts

Two short scripts that build and start Max Booster on a Replit Reserved VM,
plus a local mock of that VM to rehearse them.

| File | Purpose |
|---|---|
| `build.sh` | Install, compile, provision Python, verify. Stops at the first failure. |
| `start.sh` | Check prerequisites, set every port and mode, `exec node dist/cluster.mjs`. |
| `compile.mjs` | Builds the MaxCore API, the Vite client and the five `dist/*.mjs` bundles. |
| `required-artifacts.txt`, `check-artifacts.sh` | The files `build.sh` must produce and `start.sh` requires. |
| `mock-vm.sh` | The mock Reserved VM (see below). |
| `image-ignore.txt` | Paths the mock leaves out of its image. |

To use them for a real deployment, set `build = ["bash", "deploy/build.sh"]` and
`run = ["bash", "deploy/start.sh"]` in the deployment section of `.replit`. This
change has not been made, and a real publish has not been attempted with these
scripts.

## What the build does

1. `npm ci --include=dev --ignore-scripts` at the root.
2. `pnpm install --frozen-lockfile --prod=false --ignore-scripts` in
   `external/maxcore` and `external/pdim`.
3. `deploy/compile.mjs`: deletes `dist/`, builds MaxCore's API server, runs
   `vite build`, then bundles `server/cluster.ts`, `src/index.ts`, the two DNS
   services and the PDIM recovery worker with esbuild.
4. `script/lib/provisionPortablePython.mjs`: downloads the pinned portable
   Python 3.12 and installs the hash-locked requirements into `python_runtime/`.
5. `check-artifacts.sh`: every path in `required-artifacts.txt` must exist.

Nothing is packed, compressed or deleted, and there are no phases or state files.

## What the start does

`start.sh` needs `node`, the build output, `SESSION_SECRET` and one of
`NEON_PRIMARY_URL`, `NEON_DATABASE_URL` or `DATABASE_URL`. It sets
`NODE_ENV=production`, defaults the public `PORT` to 5000 and gives each
internal service a distinct unprivileged loopback port (a value already in the
environment wins), then replaces itself with `node dist/cluster.mjs` so the
platform's SIGTERM reaches node directly.

## The mock Reserved VM

```bash
bash deploy/mock-vm.sh image   # copy the source, run deploy/build.sh, gate the image size
bash deploy/mock-vm.sh run     # boot with deploy/start.sh and run the checks
bash deploy/mock-vm.sh all     # both
bash deploy/mock-vm.sh clean   # delete .mock-vm/
```

It uses unprivileged Linux namespaces (no Docker, no root). The image is a fresh
copy of the source mounted at `/home/runner/workspace`, with an empty home
directory and `/tmp`, running as uid 1000 and with `REPLIT_DEPLOYMENT=1`. The
workspace's `.replit [env]` values, `NODE_ENV`, `PORT`, the dev domains and
workspace PATH entries are removed from the environment.

`run` checks, and prints PASS or FAIL for each:

- no port the app uses is already taken on the host
- `/` returns its first 200 within 180 s of the start (`MOCK_VM_LIVENESS_SECONDS`),
  and that response takes under 5 s
- `/api/ready` reaches 200
- `/` is never unreachable for more than 5 s after its first 200
- the app stays up and answering for a 30 s soak
- SIGTERM makes the app exit with status 0 within 30 s
- no process from the app is left running (the `boosterstate` sidecar is
  reported as a NOTE: `server/cluster.ts` starts it detached on purpose)
- the sandbox cgroup records no OOM kills

Stop the dev workflow and any leftover app processes before `run`: the mock
shares the sandbox's network, so a process already holding one of the ports
fails the first check.

### What the mock is not

- It does not apply Replit's CPU or memory limits. It runs on this sandbox's
  4 CPUs / 8 GiB, not the 16 vCPUs / 64 GiB target.
- It does not reproduce Replit's image layering, source filtering, health
  checker, network edge or deployment PATH. The sandbox's Nix packages are
  visible to it.
- It uses the live database and provider secrets, as the dev workflow does.
- It does not start the optional gateway (:8008) or the standalone Python AI
  sidecar (:9880).
- The 8 GiB size gate counts the workspace files only. The Nix store that a
  real image also carries is not measured.

A passing mock run is evidence that these scripts build and start the app in an
environment like a deployment. It is not evidence that a Replit publish
succeeds.

Environment knobs for `mock-vm.sh`: `MOCK_VM_DIR`, `MOCK_VM_IMAGE_LIMIT_BYTES`,
`MOCK_VM_LIVENESS_SECONDS`, `MOCK_VM_READY_SECONDS`, `MOCK_VM_SOAK_SECONDS`,
`MOCK_VM_TERM_SECONDS`, `MOCK_VM_STRAY_GRACE_SECONDS`, `MOCK_VM_PORT`.

Tests: `node --test tests/deploy-mock.test.mjs`.
