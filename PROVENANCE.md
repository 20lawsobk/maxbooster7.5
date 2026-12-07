# Project provenance

**Repository:** `20lawsobk/maxbooster7.5`
**Recorded:** 2026-12-07
**Owner:** solo founder (B-Lawz Music)

## Why this file exists

This repository is the deployment trunk for Max Booster. Its Git history does not
cover the whole build: the project began on **2025-04-03**, and roughly the first
sixteen months of work live in several earlier repositories. Anyone auditing,
hiring against, recovering or selling this project needs that context in one
place, because no single `git log` reconstructs it.

Making the lineage explicit is not cosmetic. During an incident it decides
whether a change can be bisected; during due diligence it decides whether
ownership of the code can be demonstrated. This file is the map.

## What this repository's history actually contains

Verified on 2026-12-07 with `git log`, `git for-each-ref` and
`git rev-list --max-parents=0`:

| Fact                               | Value                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| Clone depth                        | full history (no `.git/shallow`)                                                               |
| Earliest commit                    | `3081cb78`, 2026-07-28 — "Update project configuration and service worker deployment settings" |
| Root commits reachable from `HEAD` | **two**: `3081cb78` (2026-07-28) and `fa3ed5c3` (2026-10-23, "Initial commit")                 |
| Total commits                      | 1,117                                                                                          |
| Commit span                        | 2026-07-28 → 2026-12-07                                                                        |
| Working branch at time of record   | `main`                                                                                         |

The presence of two unrelated root commits means the current trunk was assembled
from more than one tree at some point (an imported working copy plus a later
re-initialised repository). It is not corruption and it does not need a history
rewrite — but it does mean `git log --reverse` does not describe the project's
real beginning.

## Lineage map

The owner reports that the build is split across several earlier repositories.
Fill in the exact remotes/dates as they are confirmed; the point of the table is
that every month of work has a named home.

| Period                  | Where the work lived                     | What it contributed                                 |
| ----------------------- | ---------------------------------------- | --------------------------------------------------- |
| 2025-04 → 2026-07       | _(earlier repositories — owner to list)_ | Product foundation, pre-trunk feature work          |
| 2026-07-28 → 2026-10-23 | this repository, first root              | Deployment/production hardening                     |
| 2026-10-23 → present    | this repository, second root + trunk     | Current application, subsystems, tests, audit fixes |

When a period is confirmed, record the remote URL and the last commit SHA from
that repository next to it. A SHA is what makes an old tree recoverable.

## Continuity rules (adopt these and the gap stops mattering)

1. **This repository is the canonical trunk.** All new work lands here, on
   feature branches merged to `main`. No new side repositories.
2. **Tag every release.** `git tag -a vYYYY.MM.DD -m "..." && git push origin --tags`.
   Tags survive machine loss in a way a working tree does not.
3. **Keep an offsite mirror.** A second remote that receives `main` and tags is
   the whole disaster-recovery plan for a one-person team. Verify it by cloning
   it fresh once a quarter.
4. **Never rewrite history to stitch the old repositories in.** A grafted or
   rewritten history is harder to audit than an honestly documented gap. Add a
   row to the table above instead.
5. **Record the current state before large changes.** `git bundle create
maxbooster-$(date +%F).bundle --all` is a single restorable file, useful
   before risky refactors.

## Recovery quick reference

```bash
# Every root in the trunk's history (there should be exactly the two above)
git rev-list --max-parents=0 HEAD

# Confirm the repository is not a shallow clone
test -f .git/shallow && echo shallow || echo full

# What the two roots actually contain
git log --oneline --max-parents=0 HEAD

# Verify an offsite mirror really has the trunk and its tags
git ls-remote --heads --tags <mirror-remote>
```

## Related records

- `docs/PRODUCTION_READINESS_2026-12-07.md` — audit, fixes, verification
  evidence, blocked suites, certification status, and the deployment checklist.
- `scripts/smoke/money-loop.mjs` — one-command beat → checkout → payout smoke
  runner used to produce the live revenue-loop evidence the audit requires.
