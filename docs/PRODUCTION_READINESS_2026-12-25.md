# Production readiness: 2026-12-25

Base revision `b94ddebb`. **Decision: not yet a GO.** The defects below are fixed
in source, but the full build, Vitest suite, browser suites and live providers
were not run in this environment.

## How the defects were found

`npm run check` skips 592 files marked `@ts-nocheck`. This pass type-checked them
with the directive removed, stripped `as any` casts, applied the schema to a real
PostgreSQL 16 and prepared 462 raw SQL statements against it, and compared every
Drizzle read and write in reachable code with the declared columns.

## Deploy order

Apply before the new code starts, in this order. Both are additive and re-runnable:

1. `migrations/0105_platform_settings_key_value.sql`
2. `migrations/0106_workspace_status_columns.sql`

Deploying the code first breaks the workspace roles, workspace invitations and
status page queries until 0106 is applied.

## Fixed

| Area | Defect |
|---|---|
| MaxCore live learning | `PEAK_ARCHITECTURE` was not imported; each default run that reached admission raised `NameError` before training. |
| Studio generation | MIDI download used two functions that were never imported, so every melody, drum, chord and arrangement request failed after MaxCore finished. |
| Studio project | Rename, time signature, crash recovery, load version and discard called store methods that did not exist; loop state was always `undefined`. |
| Studio undo (`DAWCore`) | Undo of track, volume, pan, mute and solo did nothing; reorder replaced the track list with `undefined`. |
| Social inbox | A delivered reply returned an error marked retryable, inviting a duplicate reply. |
| Marketplace | A failed sale notification raised a second error from its own handler. |
| Fan storefront memberships | Cancellation reached Stripe, then failed on the database write. |
| DNS over HTTPS | Ordinary queries called an undefined function. |
| Storefront certificates | The settings table holding the ACME keys was never created. |
| Distribution analytics | Fetched provider figures, then always returned 500. |
| Executive dashboard | Always returned 500; availability is now "Not measured" instead of a fixed 99.9%. |
| Workspaces | Permissions were stored as `[object Object]`; invitations were never emailed and could not be accepted. |
| Promo cards | The image renderer did not exist. |
| Profile watch | Reported "all clear" although the check always failed. |
| Weekly insights, alerts, status page, approval history, layout presets, upload workflow | Wrote or read columns or methods that did not exist. |
| Video preview, particles | The preview method did not exist; particles were discarded every frame. |

Security: pre-save pages, promo cards, mini videos and pre-save campaigns accepted
any release id; they now require ownership. Role updates no longer accept
`workspaceId` or `isDefault` from the request. Workspace catalogs accept only the
caller's own projects.

## New gates

- `npm run check:undefined-names` (in CI): fails on undefined names and
  use-before-declaration, including in `@ts-nocheck` files. Base: 17. Now: 0.
- `tests/hidden-runtime-regressions.test.mjs`: 12 tests; 11 fail on the base.

## Verified here

- 641 Node tests pass. 50 files need packages that were not installed. The other
  failures are environmental and were present on the base revision.
- 238 MaxCore Python tests pass, unchanged. Suites needing `torch` or `fastapi` did not run.
- Server and client graphs bundle with no errors (third-party packages external).
- 952 client API calls match a mounted route.
- Migrated and fresh schemas are identical for the changed tables.

## Not finished

Found and deliberately left alone:

- **SSO/SCIM, multi-step approvals, bulk scheduling:** code expects columns and
  request shapes that do not exist. No reachable screen uses them.
- **`server/autonomous-updates.ts`:** derives "industry trends" from the clock.
  Its storage methods do not exist, so nothing is persisted. Completing it would
  feed invented data into tuning; it should be removed or given a real source.
- **`autonomousService` analytics and growth jobs:** call missing methods and
  contain fixed multipliers presented as predictions.
- **Royalty CSV import and anomaly detection:** workers exist, nothing enqueues
  jobs, and the storage methods are missing.
- **640 unreachable source files (about 284,000 lines).** Includes a second refund
  handler and royalty dispatcher that must not be wired in without review.
- **592 `@ts-nocheck` files** still hide ordinary type errors.

Required before a GO: `npm ci`, `npm run check`, `npm run lint`, `npm test`,
`npm run build`, `npm audit`, the PostgreSQL and browser suites, a real MaxCore
learning run, and sandbox evidence for Stripe, Too Lost, email and social posting.
