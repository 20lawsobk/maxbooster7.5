# Max Booster deployment scripts

Build and start Max Booster on a Replit Reserved VM, plus a local mock of that
VM to rehearse the image path without publishing.

| File | Purpose |
|---|---|
| `build.sh` | Install dependencies, run the canonical production builder, verify compressed artifacts. |
| `start.sh` | Validate config, hold liveness during restore, verify restored trees, start the cluster. |
| `compile.mjs` | Safely invoke `npm run build` with the deployment-pack flag. |
| `restore-runtime.sh` | Restore four runtime capsules plus the application remainder in parallel, cancel on first failure and enforce a timeout. |
| `required-artifacts.txt`, `required-restored-artifacts.txt`, `check-artifacts.sh` | Enforce the image and post-restore artifact contracts. |
| `mock-vm.sh` | The mock Reserved VM (see below). |
| `image-ignore.txt` | Paths the mock leaves out of its image. |

The `.replit` deployment section marks the build as a disposable publishing
copy. `build.sh` refuses to pack or remove runtime directories without the
matching root-scoped authorization. A prior zstd-6 publish reached image
layering but exceeded Replit's 8 GiB limit; the new application-remainder
integration has not yet been tested by another real publish.

## What the build does

1. `npm ci --include=dev --ignore-scripts` at the root.
2. `pnpm install --frozen-lockfile --prod=false --ignore-scripts` in
   `external/maxcore` and `external/pdim`.
3. Before installing, `build.sh` recovers any interrupted same-container pack
   from its private build-only journal. `deploy/compile.mjs` then invokes the
   canonical `npm run build`, which compiles the app, precompresses public
   assets, provisions portable Python and builds the restore/bootstrap helpers.
4. With `DEPLOY_PACK=1`, that builder uses the existing verified zstd capsule
   packer for `node_modules`, `python_runtime`, `external/maxcore` and
   `external/pdim`. It then creates `source.pdim` from application source and
   build configuration for manual recovery; its manifest records that it is not
   extracted as a startup directory. Archived source files are removed only
   after the streamed checksum and finalized manifest agree. The runtime
   social-awareness registry is restored for startup. Finally, the remaining
   Docker-visible files—including `source.pdim` and its manifest—are packed
   into `app_remainder.pdim`. The out-of-image recovery journal retains every
   removed input, and the build verifies all five startup capsule checksums
   before marking the build complete. The duplicate capsule cache is removed
   only after the final image artifact check passes.
5. `check-artifacts.sh image` requires all five capsules, manifests and
   pre-restore helpers. The mock gates the resulting workspace-file image at
   8 GiB.

Do not run this destructive packaging path in the editor checkout. The
authorization check requires the explicit publishing flags and an exact match
between the declared build root and the real working directory.

## What the start does

`start.sh` checks the compressed image, `SESSION_SECRET` and one of
`NEON_PRIMARY_URL`, `NEON_DATABASE_URL` or `DATABASE_URL`. It sets
`NODE_ENV=production`, defaults the public `PORT` to 5000 and gives each
internal service a distinct unprivileged loopback port. A small liveness server
holds the public port while the four runtime capsules and `app_remainder.pdim`
are checksum-verified and restored. The restored application remainder contains
`source.pdim` and its manifest, which remain compressed for manual source
recovery rather than being extracted at boot. Startup fails if any restore or
marker check fails. The script then stops the stub and replaces itself with
`node dist/cluster.mjs`.
Restore jobs are polled together so a failed capsule stops the other jobs
promptly. `DEPLOY_RESTORE_TIMEOUT_SECONDS` sets the overall restore limit
(default: 900 seconds).

### Where data lives

The disk of a published app is replaced at every publish. `start.sh` therefore
defaults to `PDIM_PERSISTENCE=app-storage`: sessions, queues, finished media and
learning history live in App Storage under `maxbooster-production-v1`, apart from
the workspace preview's namespace. The first start creates that namespace, and
only when it is completely empty. A new version waits up to 15 minutes for the
old one to release the store (`PDIM_OWNER_WAIT_MS`); the old one releases it
while shutting down.

### While it runs

The cluster primary (`server/clusterWorkerPool.ts`) restarts workers that exit
or freeze, and starts a replacement before a faulty or outdated worker leaves.
When no worker is listening it answers the port itself with a page that reloads.
MaxCore, its model server, BoosterState and DNS are watched the same way. If the
primary itself fails, it releases the store and exits, and the platform starts
the app again.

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
fails the first check. `run` exercises the live app against configured database
and provider credentials; it is not part of the safe image-only compression
experiment and must not be used as a deployment test.

### What the mock is not

- It does not apply Replit's CPU or memory limits. It runs on this sandbox's
  4 CPUs / 8 GiB, not the 16 vCPUs / 64 GiB target.
- It does not reproduce Replit's image layering, source filtering, health
  checker, network edge or deployment PATH. The sandbox's Nix packages are
  visible to it.
- It uses the live database and provider secrets, as the dev workflow does.
- It keeps data on its own disk (`PDIM_PERSISTENCE=disk`), not in App Storage.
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
