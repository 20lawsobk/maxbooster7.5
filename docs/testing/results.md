# Current verification outcome — 2026-12-18

The broad run started from working-tree base
`2a5ba24faea3e1bf425216c0be1669761ef11bde`. The final assessed tree is recorded
at `248d9b1dbb5bf0f7a224f8ad79a6eefbfc6ebcf3`; its final clean repository
preflight returned PASS with behavior-input SHA
`eb18b6bec95b24afa1ccec8fb8223dc4a9147b0457b8f847168b63cdd8cb23be`. See the
[current production-readiness report](../PRODUCTION_READINESS_2026-12-18.md)
for source identity, findings, journey map, release criteria and deployment
status. **No full source-stable sweep completed.**

## Full-sweep attempt

The broad run started at `2026-12-18T02:02:29Z` and ended at
`2026-12-18T02:35:50Z`. Its starting behavior-input digest was
`29c509bea73e6bf4fa8318051a944204017f691b4ae72bb5d5c495c376b58dec`.
The runner reports `sourceInputsUnchanged=false`, with `.replit` as the changed
input. During root-CI startup the workspace added a public `53 → 3001` mapping
and removed the explicit private-port flags. Two later attempts reproduced that
rewrite, including under a network namespace. The final `.replit` is restored;
the broad run below is retained as diagnostic evidence and is not a clean-source
pass.

| Group | Result | Scope |
| --- | --- | --- |
| Build | **Passed in isolated current-source worktree** | `bash deploy/build.sh` passed at `248d9b1`; compile, portable Python 3.12.13 and all 9 required artifacts verified. The worktree was removed. The outer full sweep still failed source integrity. |
| Root unit / additional | **Passed** | 3,480 unit cases; 18 additional cases. |
| Coverage contracts | **Passed** | 117 disposable database contract cases. |
| Node | **Failed** | 177 files; 1,022 passed, 2 failed, 2 skipped. The two configuration failures overlapped the `.replit` rewrite. |
| Python | **Failed / partial** | 156 files passed, 1 timed out, 2 skipped, 19 blocked; 2,146 JUnit cases, zero failures/errors and 18 skips. |
| Commerce | **Passed** | 137 passed, 1 skipped; remote provider-object tests were not run. |
| Subsystems | **Passed** | Cargo BoosterState, Go DNS, PDIM erasure, MaxCore JS security, Rust cleanup concurrency and PDIM HTTP smoke. |
| Browser | **Passed** | 5 focused cases; not full device or business acceptance. |
| Page rendering | **Passed as render observations** | 81 route shells; no page was promoted to Green. |
| HTTP | **Passed** | 529 passed, 7 skipped; no live provider delivery. |
| Bounded load | **Passed for fixture only** | 10/20 workers with 20/10-second phases; not global capacity or soak evidence. |
| Operations/recovery | **Passed for isolated fixtures** | Includes disposable SQL+PDIM recovery evidence; no production recovery. |
| Type check | **Failed in the run** | Fixed afterward; current `npm run check` passes. |
| Lint / dependency audit | **Passed** | Current lint also passes; fresh dependency audit reports zero advisories. |
| Coverage | **Failed** | 15.42% lines, 15.26% statements, 10.62% functions, 11.23% branches; 241 parser exclusions and two test error records. |
| Source integrity | **Failed** | `.replit` changed during execution. |
| Strict evidence gates | **Failed** | Platform and remediation gates exit 1; all 34,552 current checks remain unverified. |

After the run, the focused Replit config/profile tests passed 9/9 and the direct
port-contract check confirmed one public `5000 → 80` mapping, 12 entries and 11
private entries. `npm run check` and `npm run lint` passed. The new coverage-root
regression passed 2/2; the coverage command-binding tests passed 13/13. The
awareness-curriculum file that timed out in the broad Python run passed a
separate current-source retry (12/12). These scoped retries do not convert the
full run to PASS.

## Current-source acceptance register

The static register contains 81 routed declarations, 8,439 UI interactions,
3,053 backend registrations, 940 frontend API contracts, 34,552 required
checks, 181 unknown mappings and 9 invalid evidence links. All 34,552 checks
are unverified. The regenerated plan has 7,455 planning issues, including
7,436 unresolved business references and 19 stale page analyses. The current
launch audit reports source freshness `STALE`, 81 Red pages, zero Green and
2,754 criterion instances. These are missing or stale evidence counts, not
confirmed product-defect counts.

The source catalog contains 833 canonical test files, 111 support sources, 220
retained snapshots and 14 non-executable support files. Group counts overlap
and are not summed into a product-completion percentage.

## Security scans

- Dependency audit: **0** info, low, moderate, high or critical advisories.
- SAST: **0** findings.
- HoundDog: **1 CRITICAL and 13 LOW observations**. Inspection confirms the
  CRITICAL is in `server/logSanitizer.test.ts`, which uses synthetic email,
  IP and token values to verify redaction. Nine LOW observations concern
  email/name flows to email services; four concern budget/latency logging.
  These are review observations, not confirmed exploitable defects.

## Boundaries

Provider actions, live payments, public posts, production database access,
production recovery, physical devices, accessibility certification and
publishing were not part of the isolated verification. The active deployment
is reported as a public VM with no current successful build. The configured
production-build workflow was not started; the active `deploy/build.sh` did pass
in an isolated worktree. See the
[current readiness report](../PRODUCTION_READINESS_2026-12-18.md) for the
complete limits and ten release criteria.
