---
name: Publishing build authorization
description: Runtime deployment indicators cannot authorize the publishing build.
---

The user selected `deploy/build.sh` and `deploy/start.sh` as the current
Replit deployment entrypoints. The root `build.sh` and `start.sh` remain
available as a legacy capsule flow but are no longer active in `.replit`.
Changing deployment configuration does not itself publish the app.

**Why:** After developing and testing a simpler Reserved VM mock, the user asked
to finish the new build and start scripts.

**How to apply:** Keep `.replit` pointed at the `deploy/` entrypoints unless the
user asks to switch. Never treat a local mock or config change as proof of a
successful publish; do not publish without separate authorization.

The remaining notes apply to the retained root capsule pipeline and its
recovery/cleanup behavior, not to the new `deploy/` scripts unless explicitly
relevant.

**Why:** Publishing failed before npm because neither runtime deployment
indicator was available. Changing just the CLI guard would leave cleanup and
recovery-directory selection inconsistent.

**How to apply:** Keep recovery, build expectations, cleanup and payload boundaries
aligned to the same canonical root declaration. Validate with dependency-free
entry-point fixtures; a passing fixture is not a full build or publication.
Large disposable builds require a successful allocation probe, not just `df`.

Do not attribute a publishing cache survivor to a specific tool solely from
workspace cache names or a passing miniature build.

**Why:** A real publish failed after packing with a surviving `.cache`, but a
small Python startup trace did not reproduce its writer. Fixtures loading tsx
and imports from the repository retain dependencies absent from the packed tree.

**How to apply:** Distinguish verified cache-location and lifecycle fixes from
proof of the original writer. Check the payload after child shutdown, retain
failure for uncontrolled late writes, and reserve publication-success claims
for an observed real publish.

The publishing survivor was subsequently narrowed to `.cache/replit` despite
child-only cache redirection. Do not assume changing child XDG/npm/Python cache
locations controls a platform process started before that child.

**Why:** A real publishing attempt still failed after that redirection.

**How to apply:** Separate platform cache producers from application build
tools, and distinguish controlled invalidation fixtures from an observed
platform-writer trace.

Exercise the actual configured publishing command in disposable regression
fixtures, rather than maintaining a separate test-only command.

**Why:** The repaired helper and documentation agreed while the real publishing
configuration still invoked its obsolete entry point, causing another pre-npm
failure despite passing helper tests.

**How to apply:** Read the deployment argument array from configuration.
Verify each real entrypoint against its current role and preserve
rejection-before-mutation tests.

Historically, the user clarified that “original successful start and build scripts” means
the shell scripts from the August 26, 2026 publishing checkpoint.
After restoring that baseline, the user explicitly authorized connecting the
newer deployment compression and added “Both,” including adaptive compression.

**Why:** The user wants the original pack/remove/restore design with the newer
compression systems actually wired into it, not another replacement architecture.

**How to apply:** Keep the historical shell structure; compression integration
and matching restore support are authorized. Do not roll back unrelated
application files or revive a mandatory prepared-release prerequisite.
Keep the historical archive intact and never run the destructive build in the
working checkout.
The user subsequently authorized replacing the fixed sequence with a proactive
adapting task executive across build/start, explicitly to avoid indefinite waits.
Dependency-aware scheduling is now authorized; the original pack/remove/restore
behavior, historical archive, and no-destructive-build-in-checkout rule remain.
Preserve removal of successfully packed directories from the shipped image
and restoration of required runtimes at startup; the user explicitly reiterated
that this image-size reduction is part of the original design.

Keep ordinary npm compile/start verification separate from the legacy root
pipeline's destructive packing/restoration lifecycle. Reuse the existing
production application handoff rather than omitting its sidecars.
**Why:** The ordinary compiler did not produce the publishing executive, while
its dependency synchronization unnecessarily fetched tools on every build.
**How to apply:** Validate unpacked installations locally; reserve pack/remove/
restore operations for the explicitly configured publishing path.
Do not reintroduce a mandatory prepared-release prerequisite. Do not confuse
historical publish markers or runtime import checks with proven live health.