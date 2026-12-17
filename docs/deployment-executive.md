# Legacy root build and startup scripts

This file keeps its original name because other documents link to it. The
deployment executive, the build planner and the phase runner it described no
longer exist. The current `.replit` deployment uses `deploy/build.sh` and
`deploy/start.sh`; this document describes the retained root `build.sh` /
`start.sh` capsule flow, which is not the configured Replit entrypoint.

## Publishing build: `bash build.sh`

`npm run deployment:build` runs `bash build.sh`. The script runs top to bottom:

1. Take the publishing lock, authorize the build, and isolate every package
   manager cache outside the payload (`script/deployment/publishing-context.sh`).
2. Recover any interrupted pack, and resolve a compatible Node, npm and pnpm
   (`script/deployment/toolchain.sh`).
3. Run 17 steps one at a time, in this order. Each step prints its number and
   its elapsed time. The first step that fails stops the build and is named in
   the error.

| Step | What it does |
| --- | --- |
| `node` | Portable Node for the runtime |
| `cleanup` | Purge disposable agent state |
| `diffusion` | Copy the Python diffusion services |
| `dependencies` | `npm ci`, compile, FFmpeg capability check |
| `rust` | Build the `boosterstate` sidecar |
| `python` | Portable Python runtime |
| `packer` | Capsule tooling and the restore helpers in `dist/deployment/` |
| `assets` | Strict public-asset contract |
| `app_capsule` | Optional `deploy-capsule/`, only with `DEPLOY_APP_CAPSULE=1` |
| `prune` | Production-only dependencies, security audits, strip |
| `pack_node`, `pack_python`, `pack_maxcore`, `pack_pdim` | One capsule each |
| `source` | Pack and remove the source tree |
| `remainder` | Pack everything else |
| `finalize` | Verify every capsule, filenames and image size |

The old `strip` phase is now part of `prune`. The state directory is shared by
all steps and is removed on normal completion, on a failed step and on SIGTERM.
A SIGTERM stops the running step's process tree, waits for it to exit, releases
the lock and exits with status 143. A hard kill (SIGKILL) can leave the temporary
directory behind; the build does not resume from it.

Other modes:

- `bash build.sh --check` resolves and verifies the toolchain and builds nothing.
- `bash build.sh --step NAME` runs one step in place. It is for tests and
  diagnosis. Several steps are destructive (`source`, `remainder`), so never run
  them in the development checkout.

The `app_capsule` step builds `deploy-capsule/` only when `DEPLOY_APP_CAPSULE=1`
is set. Nothing reads that output at runtime. A normal build prints
`App capsule SKIPPED`. A requested capsule that fails fails the build. Any value
other than `0` or `1` is rejected; an empty value is treated as unset.

Build order rules that tests assert: runtime and source preparation finish before
the optional app capsule; pruning follows it; the dependency and runtime
capsules are packed before the source is removed; the remainder is packed after
the source; finalization verifies everything last. There are no state markers
between steps. The runner enforces the order.

## Startup: `bash start.sh`

`npm run deployment:start` runs `bash start.sh`. All logic is in `main()`, so
bash has parsed the whole script before the remainder capsule can rewrite the
file during restore.

1. Find Node by running it (a lazily loaded path can fail a file-exists check).
2. Validate the port contract.
3. Bind the liveness stub on `$PORT`.
4. Restore the five capsules in parallel with `dist/deployment/restore-one.mjs`.
   Each restore is a no-op when its sentinel exists. The first failure, or the
   time limit, stops the rest.
5. Start the Python and native sidecars, wait for the gateway, then release the
   stub's port.
6. Run the cluster until it exits or is stopped.

Liveness is separate from readiness. The stub answers the platform health check
until the cluster takes the port. It is not a readiness signal. Readiness is
logged once `/api/ready` returns `status: "ok"` with `unifiedAwareness.ready: true`.
SIGTERM and SIGINT stop every process group the script started; the cluster gets
the 26 s graceful drain, the rest get 5 s.

`bash start.sh --skip-restore` is for `npm run start`: dependencies are already
unpacked, `DEPLOY_NODE_BIN` is required, and there is no stub and no restore.

## Verification boundaries

- `tests/build-linear-flow.test.mjs`, `tests/deployment-build-steps.test.mjs`,
  `tests/start-linear-flow.test.mjs` and the existing deployment tests cover the
  step order, failure stop, SIGTERM handling and each step's gates.
- An isolated rehearsal is evidence for the step sequence and the package
  integrity path. It is not proof of a successful Replit Publishing job or of
  immunity to platform-side interruption. A completed local rehearsal does not
  count as a production publication.
- Never run destructive packing in the development checkout.
- The earlier Publishing run ended with a SIGTERM during `pack_python`. The
  cause is not established. Most build time is install, compile and compression,
  not script overhead, so these scripts do not claim to fix it.
- Toolchain resolution (pinned npm and pnpm discovery) was moved unchanged into
  `script/deployment/toolchain.sh`. Replit's publish runner PATH cannot be
  reproduced in development, so that logic is untested there.

To go back to the previous scripts, restore `build.sh`, `start.sh`,
`script/deployment/` and the matching tests from Git history before this change.
