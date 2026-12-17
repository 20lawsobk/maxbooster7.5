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

**Open candidate (needs owner decision, changes what ships):** `app_capsule` has no
runtime consumer (nothing reads `deploy-capsule/`), took about 220 s in the failed
publish, reserves 8 GiB, and gates every packer. August ran it as an optional,
non-fatal step. Making it optional or non-blocking was not done because the owner
invested in its reuse design and the project rules forbid swallowing failures.

**Why:** the owner asked what the last successful August publish did right that the
current scripts do not. The cause of the build SIGTERM is still unproven; none of
these changes is evidence that a publish will now succeed.
