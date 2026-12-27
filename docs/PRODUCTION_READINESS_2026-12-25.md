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

Apply before the new code starts, in this order. All are additive and re-runnable:

1. `migrations/0105_platform_settings_key_value.sql`
2. `migrations/0106_workspace_status_columns.sql`
3. `migrations/0107_workspace_identity_approvals_imports.sql`

Deploying the code first breaks the workspace roles, workspace invitations and
status page queries until 0106 is applied, and **every social post query** until
0107 is applied.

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

## Self-evolution (2026-12-26)

Before: every evolution cycle crashed in its first phase (`lookupAdvantage`
returns null for a feature nobody has assessed), nothing started the engine at
boot, and `autonomous-updates.ts` invented trends and metrics from the clock.

Now `autonomous-updates.ts` starts the real engine on worker 0 and audits every
hourly cycle. Upgrades follow from what a source says: posting hours, formats
and content settings from platform-algorithm news, and loudness targets used by
release checks and audio analysis. A loudness target needs the platform's own
announcement or two independent publications. Each upgrade is bounded, checked
after it goes live and rolled back on failure. The kill switch, access policy
and a stored admin pause all apply.

The engine does not write or deploy source code. New features, API migrations
and security patches are listed under "Needs Engineering" on the Autonomy page.

**Production needs `ENABLE_SELF_EVOLUTION=true` once.** The gate stays off by
default. Live sources were not reachable from the test environment, so feed
availability must be confirmed after deployment.

## Coverage (2026-12-26)

Every coverage scope now takes all code under the root instead of a folder list;
see [whole-repository coverage](testing/repo-coverage-2026-12-26.md). CI's
coverage command had always failed (`run-vitest-services.py` rejects
`--coverage`); it now runs `test:ci:coverage`. The 20% thresholds are unchanged,
so the wider scope may fail them until more code is tested.

## Gaps closed (2026-12-26)

- **Company sign-in:** OpenID Connect with PKCE and verified ID tokens. A
  workspace must prove its email domain by DNS before its provider is trusted.
  It never creates accounts and never opens an administrator account.
  **SAML is refused**, because no signed-XML verifier is installed.
- **SCIM:** `/api/scim/v2/<workspace>/Users`, hashed tokens. It controls
  workspace membership only and cannot create, rename or read accounts.
- **Approvals:** ordered steps, real approver checks, deadlines and escalation.
  The old code let any member decide any request. Approvals are recorded and
  notified; a release sent for approval cannot reach the distributor until approved; **payouts do not wait yet**.
- **Bulk scheduling:** request and table now agree; batch and posts save together.
- **Royalty statements:** CSV upload, preview and import. Rows are kept apart
  from the payout ledger, so an uploaded file cannot become a payable balance.
- **Unusual-day alerts and performance insights:** measured data only. The fixed
  multipliers, "viral" scores and projections are gone.
- **Domain registration:** contact text is escaped, transfer codes are random,
  and a missing address is refused rather than sent as "undefined".

Screens: Workspaces (Approvals, Sign-on), Login and Royalties.

## Not finished

- **640 unreachable source files.** Kept, not deleted: most are unused screens
  (141 of them studio components) and removing them is the owner's decision.
  `npm run check:source-debt` lists them in `scripts/source-debt.json`, fails
  when the list grows, and fails if six duplicate royalty and payout files are
  ever wired into running code.
- **568 files still have type checking off** (592 before). Only 62 could be
  judged without the project's installed packages; the rest need `npm ci`. The
  same check stops the number growing.
- **GitHub Actions has not run.** GitHub refuses every job: "your account is
  locked due to a billing issue". No CI result exists for these commits.
- **Vercel** also attempts a production deployment on each push to `main`; the
  latest attempt before this work failed.

Required before a GO: `npm ci`, `npm run check`, `npm run lint`, `npm test`,
`npm run build`, `npm audit`, the PostgreSQL and browser suites, a real MaxCore
learning run, and sandbox evidence for Stripe, Too Lost, email and social posting.

## Launch autopilot (2026-12-27)

`npm run launch:autopilot` follows the remaining launch jobs in order and saves its
progress in `.local/launch/` (not committed). It tests the code on a separate
copy with no live settings, backs up the database and proves the backup opens,
applies 0105 to 0107 only after a typed word, checks settings and services with
read-only requests, and checks the live app. Publishing, hand tests and password
changes stay with a person. `npm run launch:autopilot -- --status` shows progress.

Also fixed: the file scan, rename, move, duplicate, conversion and preview
endpoints no longer report work they did not do; private files are not cached;
permanent delete needs a real true/false; removing an avatar no longer deletes a
server path. Vercel deployments from Git are switched off in `vercel.json`.
