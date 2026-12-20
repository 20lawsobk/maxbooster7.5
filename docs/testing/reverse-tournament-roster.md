# Max Booster reverse-tournament test roster

Start at **#1: Max Booster as a whole**. Break that outcome into user journeys,
then into modules and shared capabilities, then into exact pages, controls,
routes, services, jobs, data contracts, and executable cases. The roster runs
from the product down; test evidence is collected at the leaves and rolled up
to the product gate.

This is a scope and evidence format, not a claim that a source file has passed.
Use the [functional journey template](functional-journey-template.md) for every
behavioral leaf. Keep the current source-bound machine register and test-run
receipts as the evidence for each roster entry.

## Roster shape

```text
#1  Max Booster — whole-product outcome
├── #1.1  Reach, join, and manage an account
│   ├── public entry and account recovery
│   ├── registration, verification, and onboarding
│   └── role, entitlement, and session behavior
├── #1.2  Create and manage music
│   ├── projects, uploads, and saved work
│   ├── MaxCore text/image/audio/video capabilities
│   └── Studio, DAW, browser audio, and native-plugin paths
├── #1.3  Grow an audience
│   ├── social connections and content workflows
│   ├── campaigns, outreach, events, and analytics
│   └── notification, consent, and delivery outcomes
├── #1.4  Sell, license, and collect revenue
│   ├── Beat Money Loop generation and marketplace listing
│   ├── browse, purchase, license, download, and ownership
│   └── billing, refunds, royalties, and settlement
├── #1.5  Release and distribute music
│   ├── catalog and release preparation
│   └── Too Lost authorization, submission, delivery, and receipts
├── #1.6  Get help and administer the platform
│   ├── support and account recovery
│   └── administrator, moderation, security, and audit actions
├── #1.7  Shared product foundations
│   ├── authentication, authorization, tenancy, and entitlements
│   ├── PostgreSQL, PDIM/storage, queues, workers, and recovery
│   ├── MaxCore awareness, generation, and real digital-GPU serving
│   └── provider adapters, accessibility, localization, and mobile/offline
└── #1.8  Repository and runtime integrity
    ├── every active source, test, route, control, and contract
    ├── configuration, build scripts, native subsystems, and artifacts
    └── every documentation, generated file, archive, report, and asset
```

Treat this as the starting hierarchy. Derive actual child IDs from the current
platform register and repository inventory; do not invent pages, roles, or
provider behavior from a label in this diagram. A route, service, or shared
capability may support several journeys. Give it one canonical leaf ID and
reference that leaf from each parent instead of duplicating its test or evidence.

## What counts as a leaf

Put every path in the repository inventory into the roster: tracked and
untracked inputs, source, tests, configuration, documentation, reports,
generated output, archives, binaries, and assets. Lifecycle labels choose the
right validator; they do not remove a path from test scope.

For active behavior, map at least:

- Every registered page to its page-state, access, persistence, and relevant
  user-action checks.
- Every declared UI interaction to its actual handler/request and visible
  success, error, disabled, retry, and cancellation behavior.
- Every backend route and frontend API contract to its response, input,
  authorization, ownership, and durable-state checks.
- Every service, worker, scheduler, and subsystem to its real caller and owned
  contract. Test shared services through each materially different consumer.
- Every executable test file to an exact command, case result, and current
  source identity; an indexed test file is not an executed pass.
- Every configuration, script, and native source to syntax/build checks plus
  the runtime contract it implements.
- Every binary, asset, and generated artifact to integrity/provenance checks
  and its real consumer's load, decode, access, or restore behavior.
- Every document, report, archive, historical copy, and unreferenced source to
  a leaf that validates its links/content or hashes/provenance and verifies its
  actual consumer or retention behavior. Do not call these user-behavior passes;
  test their own stated contract while keeping them in scope.

Every path stays in scope even when it is not executable behavior. A file that
is not consumed at runtime still gets a check for its declared role, provenance,
integrity, and the build's intended decision to include or omit it from runtime
packages.

## Mini-suite record

Keep one record per parent suite and one per leaf:

| Field | Required evidence |
| --- | --- |
| Roster ID and parent | Stable path such as `#1.4.2`; all direct children named |
| Target identity | Platform-register ID, path, symbol/route/control, and source hash |
| User outcome | Actor, goal, entry point, expected visible result, and next action |
| Boundary | Database, storage, queue, MaxCore, provider, device, or deployment fixture |
| Test | Exact file and case, command, run ID, and current pass/fail receipt |
| Status | `PASS`, `FAIL`, `BLOCKED`, or `UNVERIFIED` |
| Missing work | Unrun children, unresolved mappings, unsupported capability, or failure |
| Cleanup | Result for every fixture and process owned by the test |

Use the statuses consistently:

- **PASS:** the exact applicable behavior assertions ran against the current
  source identity and passed. The test proves the user outcome, not just a render,
  import, route match, line hit, or mocked call.
- **FAIL:** an executed assertion failed, or the test harness failed in a way that
  prevents the required behavior from being verified. Separate product failures
  from test-infrastructure failures in the evidence.
- **BLOCKED:** the check requires an unavailable authorization, provider,
  hardware device, real deployment, or other explicit capability. State what is
  missing; do not use a mock receipt as a real delivery pass.
- **UNVERIFIED:** no exact current behavioral receipt exists, the run stopped
  early, the evidence is stale, or the target mapping is unresolved.

## Roll-up rules

The #1 product gate is **PASS only when every required descendant is PASS**, all
inventoried repository paths and declared runtime surfaces have roster leaves,
and no required mapping or child is missing. Never average statuses or let high
line coverage cancel a failed user journey.

Roll each parent up using this order:

1. Any failed child makes the parent `FAIL`.
2. With no failures, any blocked required child makes the parent `BLOCKED`.
3. With no failures or blockers, any unverified or missing child makes the
   parent `UNVERIFIED`.
4. The parent is `PASS` only when every required child passes.

Show counts by status and list the next unresolved children. A percentage may
help plan work, but it never changes a parent status.

Never close a leaf by excluding its file type. If a check cannot run because a
required capability is unavailable, keep the file in the roster and mark the
leaf `BLOCKED` or `UNVERIFIED`, with the exact missing evidence.

## Execution order

Keep the roster top-down while running one bounded mini-suite at a time:

1. Rebuild the repository inventory and stable target register for the current
   source revision.
2. Define each top-level user journey, roles, success outcomes, and dependencies.
3. Run the isolated shared-foundation suites needed by those journeys.
4. Run each page, control, route, service, worker, and subsystem leaf with the
   functional journey template. Retain exact evidence for every leaf.
5. Run cross-surface failure, retry, replay, concurrency, access, recovery, and
   cleanup checks; link each receipt to all applicable parent journeys.
6. Keep live providers, production effects, hardware, desktop/mobile devices,
   and production deployment as separate gates. Never mark them passed from a
   local simulation.
7. Recompute the parent statuses from leaf receipts and re-run only stale or
   failed leaves after a correction.

Serialize memory-heavy suites and tests that share databases, ports, or services.
Use disposable fixtures. Never mutate production or shared development data,
send public posts, spend ad budget, submit releases, perform payouts, or deploy
as a test.

## Initial roster baseline

The first full tracked-path inventory contained **26,475 paths**. The latest
snapshot after adding two documentation leaves contains **26,477 tracked paths**:

| Path lifecycle | Count | Validation focus |
| --- | ---: | --- |
| Source | 2,864 | Behavior, callers, contracts, and failure paths |
| Imported source | 738 | Local subsystem contracts, build, and real consumers |
| Tests | 874 | Exact execution, assertions, and source-bound result |
| Configuration | 223 | Syntax, semantic rules, and runtime/build effects |
| Documentation | 714 | Links, examples, references, and consistency with behavior |
| Generated | 241 | Producer identity, reproducibility, integrity, and real consumers |
| Archives | 693 | Checksums, contents, restore/retention behavior, and consumer boundaries |
| Assets | 164 | Format/decode, integrity, licensing metadata, and consumer behavior |
| Binaries | 53 | Integrity, ABI/runtime compatibility, and actual loading behavior |
| Reports | 19,913 | Provenance, source/run identity, freshness, and integrity |

The first-scan counts above are retained as a baseline; current counts must come
from the source-bound inventory for the run being reviewed. These counts keep
every path in scope; the validation focus column changes the check type, not
membership in the roster.

The first platform register found **81 routed page declarations, 8,455 UI
interaction declarations, 3,311 backend registrations, 940 frontend API
contracts, and 3,650 scanned TypeScript/JavaScript files**. It emitted **36,047
required UI/API checks, all `UNVERIFIED`**, with **408 unresolved mappings, 9
invalid evidence links, and no completed coverage files**. Those checks do not
yet materialize the full per-path roster above, and these counts are not
functionality passes. The underlying source and run receipts are retained under
`.local/repository-verification/runs/`.

### Latest root CI mini-suite

The corrected `npm run test:ci` completed its preceding Node test commands, then
exited **1** in the Vitest unit suite. The JUnit receipt reports **3,521 tests:
3,511 passed, 10 failed, 0 errors, and 0 skipped**. The failures are:

- `server/services/__tests__/collaborationMediaPlane.test.ts`: the local SFU
  worker did not report healthy during the readiness assertion.
- `tests/unit/pdim-recovery-operator.test.ts`: the admin-boundary source
  assertion did not match the current shared middleware implementation.
- `tests/unit/publishing-payload-cleanup.test.ts`: four cases hit a conflict
  between `.dockerignore` excluding `.replit` and the packager's protected-path
  policy.
- `tests/unit/readiness-gauge.test.ts`: current-repository environment checks
  failed under both generic and media profiles.
- `tests/unit/request-path.test.ts` and
  `tests/unit/session-throttle-protocol.test.ts`: module initialization rejected
  a non-canonical PDIM endpoint.

These are findings to triage, not passes or automatic product diagnoses. This
run did not execute the remaining repository groups or the full page roster.

The initial full-run attempt passed the production build and the additional root
suite. The root CI suite reported 190/191 passing; the failing publishing test
could not load `script/lib/deploymentControlFiles.js` from
`script/lib/dockerignoreScan.ts`. The run then exited during coverage before
the remaining repository groups completed. Therefore the root product roster
remains **UNVERIFIED**; the import failure is recorded as a test-harness
`FAIL`, and suites that did not run remain `UNVERIFIED`.
