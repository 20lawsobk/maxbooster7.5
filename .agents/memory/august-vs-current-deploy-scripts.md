---
name: August publish scripts vs current build/start
description: What the last successful August publish actually ran, how to recover it, and which differences were ported or deliberately not ported
---

**Recovering history:** the local clone is shallow (August commits absent). The
GitHub connector's contents/commits API returns the August files at any commit.
List commits by date and filter the subject "Published your App"; the last August
publish checkpoint is 2026-08-26 09:31 UTC. `docs/archive/production-variants-2026-08/`
holds hashed copies of the same scripts.

**What August ran:** a linear `build.sh` (fast path when prebuilt `dist/` is
committed) that packed only node_modules, python_runtime and source with xz, and
a `start.sh` that started the liveness stub right after finding Node, blocked boot
only on the node_modules restore, and restored Python/MaxCore/PDIM in the background.
The tracked repo was about 250 MB (external/ about 85 MB), so August is not a
like-for-like timing baseline for today's five-capsule, zstd-19, executive build.

**Ported:** the stub must bind the public port before any slow executable runs.
The FFmpeg resolver (first exec lazy-loads from the Nix store; 11 s measured cold in
dev, more under ztoc lazy loading) used to run before the stub, leaving the port
unbound. Order now: Node, shell port contract, stub (EXIT trap kills it on a FATAL),
FFmpeg resolver, compiled `.replit` cross-check, exec executive.

**Deliberately not ported:** background restore of Python/MaxCore/PDIM. They are
consumed at app startup now (local supervised subsystems, required Python), so
backgrounding races their consumers. See the PDIM restore readiness entry.

**App capsule is opt-in (owner approved, to be tested by publishing):** `app_capsule`
has no runtime consumer (nothing reads `deploy-capsule/`) and took about 220 s in a
failed publish. August ran it as a non-fatal step; the project rules forbid swallowed
failures, so the phase now builds only with `DEPLOY_APP_CAPSULE=1`, otherwise it
prints an explicit skip and writes a `skipped` marker. Enabled-and-failing still fails;
`prune` rejects a `skipped` marker when the capsule was requested; values other than
0/1 are rejected (empty = unset). The plan graph is unchanged: the phase stays a
preparation barrier. The owner said to revert if publishing does not improve.

**Publishing runs phases sequentially** (`sequential-build.mjs`; docs/deployment-executive.md),
not through the capacity-aware executive. Plan memory/io reservations and "overlap
pack_python with the capsule" ideas therefore have no effect on Publishing; any phase
removed from the path saves its full duration.

**Why:** the owner asked what the last successful August publish did right that the
current scripts do not. The cause of the build SIGTERM is still unproven; none of
these changes is evidence that a publish will now succeed.
