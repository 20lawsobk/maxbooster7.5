# Publishing build authorization

## Active Replit publishing configuration

The tracked `.replit` file selects the compressed deployment build and startup:

```
build: bash -c DEPLOY_PACK=1 PUBLISH_PAYLOAD_CLEANUP=1 PUBLISH_BUILD_ROOT="$(pwd -P)" bash deploy/build.sh
run:   bash deploy/start.sh
```

The build command explicitly authorizes packing only in Replit's disposable,
root-scoped publishing copy. It installs locked dependencies and invokes the
canonical production builder, which compiles the app, precompresses public
assets, provisions portable Python, and creates four verified zstd runtime
capsules. It checks the image before removing the duplicate capsule cache.
Startup keeps a liveness listener active while it restores and validates every
runtime capsule; it launches the cluster only after those checks pass. Replit
invokes build and run separately and in order. The isolated image build is not a
real publish, and no publish with these scripts has been attempted.

## Retained root capsule pipeline

The root `build.sh` / `start.sh` and their `npm run deployment:*` aliases remain
available as a legacy capsule-packaging flow, but `.replit` no longer selects
them. The rest of this document describes their recovery and cleanup safeguards
and the isolated fixtures that exercise those legacy entrypoints.

**Packing is destructive to its publishing copy. Never execute the complete
root capsule build in the working checkout.** The historical and comparison
script versions are archived under `tests/fixtures/deployment-versions/`.

### Legacy recovery helper (not the Replit publish command)

An older direct shell invocation is not accepted by the current `build.sh` and
must not be used as a publication command:

```
bash build.sh --publish-disposable-copy .
```

The legacy recovery helper still supports isolated disposable-copy fixtures:

node script/lib/deploymentPackRecovery.mjs --publish-disposable-copy .

Use it only from the dedicated fixture harness with a disposable copy and
verified scratch capacity; it is not a second production deployment path.

Replit documentation describes `REPLIT_DEPLOYMENT=1` on running published apps;
it does not guarantee that indicator during build. Neither it nor
`REPLIT_DEPLOYMENT_ID` is build authorization.

The explicit CLI declaration is the trust boundary (operator consent, not
cryptographic proof of a platform container). The helper validates that its own
root, cwd, and the declared root are the same real, non-symlink directory. It
rejects inherited packing/cleanup/root declarations rather than silently
overriding them. It then supplies `DEPLOY_PACK=1`,
`PUBLISH_PAYLOAD_CLEANUP=1`, and the absolute `PUBLISH_BUILD_ROOT` to recovery and
the npm build child. Do not persist these variables in project settings or
export them into development shells.

Every mutating recovery entry and build expectation validates that tuple.
Cleanup additionally validates its target root. Runtime indicators alone never
enable packing, relocate recovery, or authorize cleanup. `DEPLOY_PACK=1` alone
remains a packing simulation with in-tree recovery and no publishing cleanup.
It is still destructive packing, so simulations must run in disposable copies.

Publishing recovery metadata lives in `/tmp/maxbooster-build-recovery-<sha256(root)>`,
independent of runtime IDs. It survives same-container command reentry but not
container replacement. The journal contains only paths and checksums, not
copies of the uncompressed dependency trees. After each capsule archive and
manifest commit, the build records their checksum before deleting the source.
Recovery verifies that recorded artifact and merges only missing entries,
preserving later edits. Source and app-remainder capsules recover scattered
files; the runtime capsules recover their directories. The app-remainder
capsule restores `source.pdim` first when that manual-recovery archive was
already packed into it.

The bootstrap helper and dependency control files remain outside capsules, so
Node can recover build sources before npm/tsx loads. Concurrent owners,
conflicting local/external journals, unsafe destinations, absent capsule
records, and corrupt or missing recovery artifacts fail closed. Schema-1
journals from builds interrupted during the old snapshot step remain readable;
new builds do not create full-tree snapshots. Local simulation cannot ignore
an outstanding publishing journal for the same root.

Recovery bytes remain in the already-required capsule outputs, not a second
uncompressed copy in `/tmp` or the uploaded workspace. Cleanup still enforces
protected runtime files and symlink checks. Payload and Nix accounting, the
7.5 GiB safety budget, model validation and dependency security gates are
unchanged.

Tests:

```
env -i PATH="$PATH" HOME=/tmp node --import tsx --test tests/publishing-build-entry.test.mjs tests/deployment-recovery-location.test.mjs tests/deployment-control-files.test.ts tests/deployment-contracts.cjs
env -i PATH="$PATH" HOME=/tmp node node_modules/vitest/vitest.mjs run tests/unit/publishing-payload-cleanup.test.ts tests/unit/deployment-pack-reentry.test.ts
```

The entry-point fixture uses real npm, recovery, capsule packing and cleanup,
with a tiny build script instead of the full application. It is not evidence
of a successful full application build or publication.

The wiring regression reads both deployment commands from `.replit`, verifies
they select the new scripts, and checks the legacy aliases still dispatch to
the retained root scripts. Separate installer fixtures exercise verified
payload replacement and rejection before mutation. Packing regressions derive
the preparation command from its real implementation and execute it only inside
disposable fixtures. They verify one npm build per preparation invocation, the canonical root context, absent
and empty runtime indicators, repeated recovery, and rejection of inherited
authorization before npm or filesystem mutation. Testing a separately written
helper command alone does not validate the publishing configuration.

## Workspace Python environment exclusion

The root `venv` is development state, not the portable runtime. Its Python
wrapper may point outside the publishing tree into the host Nix store.
`/venv/` is excluded by the real publishing policy, and the simulation copier
excludes the same top-level name before traversing it. Nested dependency
directories named `venv` are not covered by this root-only rule.

App-remainder selection omits these development files. Authorized publishing
cleanup removes only the excluded copy without following its links. The
workspace original and external interpreter targets are not cleanup inputs.
Surviving external, broken, cyclic and excluded-target links still cause
failure before deletion.

Production continues to use the separately built and verified portable Python
capsule. The four runtime capsules, their manifests and bootstrap helpers remain
outside `app_remainder` and retain their existing protected-path and
runtime-validation requirements. `source.pdim` is deliberately included inside
`app_remainder` as a manual-recovery archive; it is verified after the
application remainder is restored but is never extracted as a source tree
during startup.

Focused fixture regressions:

```
env -i PATH="$PATH" HOME=/tmp node node_modules/vitest/vitest.mjs run tests/unit/publishing-payload-cleanup.test.ts tests/unit/dockerignore-scan-sensitive-paths.test.ts tests/unit/production-simulation-copy.test.ts tests/unit/deployment-pack-reentry.test.ts --maxWorkers=2
```

These fixtures test selection, copying, packing, authorized cleanup and
measurement. They are not a full application build or successful publication.

## Publishing cache lifecycle

The publishing entry point gives its npm child a private, mode-0700 temporary
cache directory outside the payload. XDG, npm (both environment spellings),
Node compile, BoosterState Cargo, pip and uv caches point into that directory.
The override is child-only: HOME, credentials, workspace cache locations and
Python environments are not changed. Only the newly allocated directory is
removed when npm exits, including failure exits.

Nix/Python closure accounting runs before physical cleanup. The image budget
uses cleanup's returned measurement, and a final read-only exclusion/symlink
assertion runs after journal completion. A late writer still fails publishing;
there are no retries, exemptions for `.cache`, or suppressed safety checks.

Physical cleanup is dependency-ordered: remove excluded configuration/source
inputs first, rescan and validate surviving links, then remove policy-excluded
`.cache` roots once. This includes an excluded cache first created during input
removal. Non-excluded caches are retained and measured. Writes after the cache
phase still fail the final assertion; cache files are not permitted to survive.

Cache-isolation and entry-point verification:

```
env -i PATH="$PATH" HOME=/tmp node --test tests/publishing-cache-isolation.test.mjs tests/publishing-build-entry.test.mjs tests/deployment-recovery-location.test.mjs
```

The configured-entry fixtures deliberately inherit in-payload cache paths,
write to redirected caches during the build and on child exit, and inspect the
payload after npm and the publishing helper have exited.