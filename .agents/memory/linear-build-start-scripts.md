---
name: Linear build.sh / start.sh design
description: Why Publishing uses two linear shell scripts, and the idioms that make them testable and safe to restore over themselves
---
Publishing runs `build.sh` (17 ordered steps, one runner) and `start.sh` (one `main()`), replacing the former bootstrap, planner, phase runner and startup executive. The user chose this ("test it; revert if it fails") but nothing is proven until a real publish.

**Why:** the old layers (about 2,000 lines) added indirection without being where build time goes (install, compile and compression dominate). The SIGTERM during `pack_python` is still unexplained, so the rewrite does not claim to fix it.

**How to apply:**
- `build.sh` ends with `if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi`, so tests can `source build.sh` and call `run_steps` or one `step_*` directly. Sourcing does not load `publishing-context.sh` or `toolchain.sh`; `build_all` does, so tests that need them must source them.
- `start.sh` keeps all logic inside `main()` because the app-remainder capsule can rewrite `start.sh` while it restores; bash must have parsed the whole function first.
- Steps run as backgrounded subshells under `set -m` so SIGTERM stops the step's whole process group; never call a step inside `if`, `!`, `&&` or `||`, which disables errexit inside it.
- Step order is enforced by `STEPS`; the old on-disk markers were dropped, and tests assert order instead.
- Toolchain (pinned npm/pnpm discovery) was moved unchanged into `script/deployment/toolchain.sh`; the publish runner's PATH cannot be reproduced in development, so it is untested there.
- `git rm` hits `.git/index.lock` here and needs `DANGEROUSLY_ALLOW_GIT=1`; deleting with `rm` is enough.
- Revert is a git restore of `build.sh`, `start.sh`, `script/deployment/` and the matching tests.
