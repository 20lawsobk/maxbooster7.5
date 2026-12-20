---
name: Mock Reserved VM harness
description: How deploy/mock-vm.sh imitates a Reserved VM without Docker or root, the traps found while building it, and what a passing mock run does and does not prove.
---

A local mock (`deploy/mock-vm.sh`, new simple `deploy/build.sh` + `deploy/start.sh`) builds a copy of the source and boots it as a deployment using unprivileged user/mount/PID namespaces (`unshare --user --map-root-user --mount --pid --fork`, then a nested `--map-user=1000`). It shares the sandbox's network namespace, so ports are real host ports.

**Why:** the owner reports no successful publish since August 2026 and wants the deployment rehearsed in a Reserved-VM-like environment. A mock cannot prove a real publish works; report observed results only.

**How to apply:**
- Mount order matters: once `/home/runner` is replaced, the dev workspace paths are unreachable. Stage the image/home/tmp binds on a tmpfs at `/srv` first (never `/mnt`, it holds the Nix store root). Read `.replit` before hiding the workspace.
- `--mount-proc` is denied, so the host `/proc` stays visible: stray detection uses an env marker in `/proc/*/environ`, and host PIDs show up.
- Orphaned dev processes (dns-node/dns-api via tsx, the Python AI server) from an earlier dev workflow survive in the sandbox and hold 5353/8080/9878/9879. They make a mock run fail on EADDRINUSE or let a stray answer for MaxCore. The mock now fails fast if any app port is busy; kill the leftovers first.
- `.dockerignore` semantics for a real deploy are unknown; it excludes `shared/`, which the compile step needs. The mock filters its image with `deploy/image-ignore.txt` instead.
- `server/cluster.ts` spawns `bin/boosterstate` detached and reuses a running one, so it survives SIGTERM by design. The mock reports it as a NOTE, and any other survivor fails.
- The primary releases its health port on the worker's `online` event (process started), not when it is listening, despite the comment saying "listening". This opens an unbound-port window while the worker loads; the measured outage varied run to run (0-8 s on 4 CPUs, longest under concurrent CPU load); the mock fails it above 5 s.

For isolated local-Postgres fixtures, `/var/tmp` is read-only in this Replit sandbox, while `/dev/shm` is writable and remains visible inside the mock's mount namespace. Put the Unix socket directory under `/dev/shm` when the app must reach a fixture started outside the mock VM.

**Why:** A TCP listener would need a network path, while the safe fixture must stay local; the first socket path failed because `/var/tmp` was read-only.

**How to apply:** Start PostgreSQL with TCP disabled and its Unix socket in a unique `/dev/shm` directory; verify that the mock replaces only `/tmp` and the home mount before relying on that path.
