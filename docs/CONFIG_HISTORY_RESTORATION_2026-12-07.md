# Configuration history restoration — what the git history actually contains

**Date:** 2026-12-07
**Scope:** every commit reachable from `HEAD` (1,118), plus every in-repo copy of an
earlier version (`imports/maxbooster7.5`, `.task123-publishing-candidate`, and the
server snapshots under `reports/fix-all/.snapshots/`).
**Question:** for each feature currently in Max Booster, did an earlier version have a
better configuration that was lost, and can it be reinstated?

## TL;DR

The history does not contain a set of lost, better configurations. It cannot: the
application source did not evolve in this repository.

- **1,790 of 2,042 tracked source files have exactly one commit** (87.7%). A file with
  one commit was added once and never changed, so it has no configuration history.
- The application entered in two bulk imports — `95e3a09b` (2026-10-30) and `89e8b6c8`
  (2026-11-01, 11,532 files). Before that, the repository held an unrelated scaffold.
- Every prior full copy of the application in this repository is **byte-identical** on
  every configuration file (`server/config/*`, `shared/config/platformRules.ts`,
  `server/services/diffusion/tune_config.json`, `vitest.config.ts`).
- Across all prior versions, the complete set of changed configuration literals is
  **24** (import copy) and **100** (August server snapshots). Six of those are numeric.
  Every one of the six is a bug fix, an honesty fix, or a safety fix.
- What history *does* show is **capability removal, not tuning loss** — features whose
  handlers now declare themselves unavailable because they never had a verified
  provider operation. Reinstating their old "enabled" defaults would re-create false
  success claims, which the audit work in this repository deliberately removed.

No runtime configuration was reinstated, because every candidate would undo a fix. The
one-line items that are genuine product decisions (not optimisations) are called out
below with their exact location.

## Method

The audit is reproducible with the tool added in this change:

```bash
node scripts/audit/config-history.mjs summary
node scripts/audit/config-history.mjs env-defaults
node scripts/audit/config-history.mjs snapshot 89e8b6c8^ --prefix=imports/maxbooster7.5/
node scripts/audit/config-history.mjs snapshot reports/fix-all/.snapshots/ts-server-1786102456133
```

It writes `reports/config-history/2026-12-07/{summary,env-defaults,snapshot-*}.{json,md}`.
The analysis covers three classes of configuration:

1. Environment-tunable defaults (`process.env.X || default`, `parseEnvInt`,
   `parseEnvBool`, Zod `.default`).
2. Named literal constants and object properties in every source file.
3. Every `.env.example` revision, compared key by key.

## Evidence

### 1. Repository shape

| Metric | Value |
| --- | ---: |
| Commits reachable from `HEAD` | 1,118 |
| Root commits | 2 (`fa3ed5c3`, `3081cb78`) |
| Tracked source files scanned | 2,042 |
| Files with exactly one commit | 1,790 (87.7%) |
| Files with more than one commit | 252 |
| Most-revised file | `server/index.ts` (21 commits) |

Chronology: 20 commits in 2026-07, 293 in 2026-08, 170 in 2026-09, 337 in 2026-10,
285 in 2026-11, 13 in 2026-12. The October and November totals are dominated by import
and reconciliation commits, not incremental feature work.

### 2. Prior full copies are identical where it matters

`imports/maxbooster7.5` held 5,059 files before the move. Mapping it onto `HEAD`:

- Files that exist in the old copy but not now: **2** (both assets, no configuration).
- `server/config/defaults.ts`: identical except for database-URL selection (a later,
  better feature) — every queue, pool, timeout, retry, rate-limit, session and
  monitoring value is unchanged.
- `shared/config/platformRules.ts`: identical.
- `server/services/diffusion/tune_config.json`: identical.
- `.env.example`: **284 keys then, 301 now, 0 removed**, 6 values changed, and all 6 are
  port renumbering from the deployment split (`7777→9877`, `8009→9880`, …).

The August `reports/fix-all/.snapshots/ts-server-*` trees (361 files each) were also
compared against `HEAD`: 100 literal changes, 2 numeric reductions, 3 numeric
increases, 95 copy or status changes.

### 3. Configuration deltas, complete list

Numeric changes across every prior version:

| File | Key | Was | Now | Why the change is correct |
| --- | --- | ---: | ---: | --- |
| `vitest.config.ts` | statements / functions / lines | 100 | 20 | The 100 gate was aspirational; measured coverage in `reports/coverage-producer/` is 9–11%, so 100 could never pass. See below. |
| `server/routes/files.ts` | `maxFiles` | 10 | 1 | The route uses `upload.single("file")` and `requireAuthOnly`; a 10-file limit contradicted the middleware. |
| `server/services/algorithmIntelligence.ts` | `impressionRatio` | 1 | 62 | 1 was a placeholder floor; 62 is a real benchmark. |
| `server/services/algorithmIntelligence.ts` | `followerGrowth` | 0 | 0.6 | Same. |
| `server/services/algorithmIntelligence.ts` | `hashtagReach` | 50 | 48 | Fallback metric for a missing benchmark; either value is arbitrary, current matches the adjacent defaults. |
| `server/services/aiContentService.ts` | explanation `confidence` | 0.92 | 1 | Only case where the older value is arguably better: a logged explanation should not claim certainty. Cosmetic — it labels an audit row, not a scoring decision. |

The non-numeric deltas are copy, status vocabulary, or safety fixes. The safety ones
must not be reverted:

| Change | Consequence of reverting |
| --- | --- |
| `server/safety/envValidation.ts`: `DATABASE_URL.required` true → false | Deployments using `NEON_PRIMARY_URL` (the current primary) would fail validation. |
| `server/routes/bootstrap.ts`: `private, max-age=30, stale-while-revalidate=60` → `private, no-store` | Per-user bootstrap payload would be cached and served stale across users. |
| `server/safety/stripeWebhookSecurity.ts`: Redis + in-memory 24 h dedupe → durable `commerce_webhook_inbox` with leases and receipts | Reverting to the TTL cache loses dedupe across restarts and workers. |
| `server/services/multimodalGenerationService.ts`: redirect `follow → manual` | Re-opens SSRF via redirect chains. |
| `server/routes/vstBridge.ts`: `nativeProcessing` true → false | Claims a native host that is not present; VST routes now return 503 instead of false success. |

### 4. Feature-by-feature result

| Feature | Best configuration found in history | Current | Decision |
| --- | --- | --- | --- |
| Beat money loop (`beatMoneyLoopService`, admin cycle routes) | Import version | Same, plus 2026-12 admin endpoints | Nothing to restore |
| Marketplace / storefront checkout | Import version; `distributedCache.getOrSet` present in both | Same caching, license enum `basic/premium/unlimited/exclusive` unchanged | Nothing to restore |
| Payouts / KYC | Import version; `kycRateLimiter` present in both | Same | Nothing to restore |
| Social suite (platform rules, OAuth state) | `platformRules.ts` unchanged since import; OAuth state TTL moved into `createSocialOAuthState` | Equivalent | Nothing to restore |
| Advertising / autopilot | Older route had `organic_amplification` methodology and inline AI pipeline | Rewritten onto MaxCore with verified contracts; `methodology` reports `unavailable` | Rewrite, not regression — see backlog |
| MaxCore awareness engine | 15 revisions, all Nov 8–28 | All additive/hardening; no tuning constants removed | Nothing to restore |
| Distribution / QC | Import version | Same, with honesty fixes on Content ID and ISRC status | Nothing to restore |
| Studio / VST | Import version; VST reported native processing | Reports unavailable | Capability, not config |
| Uploads | `maxFiles 10` | `1` | Old value was inconsistent with `.single()` |
| Build (`vite.config.ts`) | Hand-written `manualChunks` splitter (studio, vendor-react, vendor-ui, vendor-animation, vendor-state, vendor-charts, audio) | `classifyClientChunk` with the same buckets plus telemetry, canvas, forms, icons, utils; Rolldown-native `codeSplitting` and `oxc` minify | Full refit — superset, nothing lost |
| Build/deploy scripts | Earlier `build.sh` with fast/slow paths | Current version is stricter (error traps, state dir, integrity checks) | Hardening |
| Test gate | Coverage 100 for statements/functions/lines/branches | 20 for three dimensions, branch gate dropped | See below |
| Registration | `userRegistrationEnabled: true` | `false` | **Owner decision** — see below |

### 5. The one real quality-gate reduction

`vitest.config.ts` moved from `100` to `20` on 2026-11-27 (`50e0afda`). This is the only
change in the whole audit that lowered a quality bar rather than a claim.

Restoring `100` is not viable: the only coverage measurements in the repository
(`reports/coverage-producer/`) record 9.97–11.45% lines, 9.02–10.53% statements,
7.85–9.21% functions and 6.06% branches. CI does enforce the gate
(`npm run test:ci -- --coverage` in `.github/workflows/ci.yml`), so before touching it
the last CI coverage artifact should be read to confirm what the current include set
actually measures; the 20 gate sits above the recorded 9–11%, and the `branches`
threshold was dropped rather than set.

The correct fix is to re-baseline from a fresh coverage run and add the missing branch
dimension at the measured floor, not to restore a number that cannot pass. That changes
the test contract and needs the measured number in hand; it was not guessed here.

## Product decisions that are not optimisations

Two historical values are genuine product choices. They are one line each and were left
alone deliberately:

1. **Open registration** — `server/routes/admin.ts` reports
   `userRegistrationEnabled: false`; the import version reported `true`. Only the owner
   can decide whether the platform should accept public sign-ups.
2. **Explanation confidence** — `server/services/aiContentService.ts:282` logs
   `confidence: 1` for AI explanations; the import version logged `0.92`. Restoring
   `0.92` is defensible but changes no behaviour beyond an audit label.

## Where the missing configurations actually are

`PROVENANCE.md` records a 16-month gap (2025-04 → 2026-07) that is split across several
other repositories. If the tuning you remember — model choices, price tiers, campaign
defaults, awareness weights — came from those months, it is not in this repository and
cannot be recovered from this history. Run the same tool against those repositories:

```bash
node scripts/audit/config-history.mjs summary
node scripts/audit/config-history.mjs snapshot <their-final-ref> --prefix=<app-root>/
```

## Capability backlog (the real gap)

What history shows as "better" is mostly *enabled* rather than *tuned*. These handlers
declare themselves unavailable today; restoring their old defaults would restore false
success messages, so the work is implementation, not configuration:

| Feature | Location | Missing capability |
| --- | --- | --- |
| Release-day social blast | `server/services/musicWorkflowAutomationService.ts:331` | Verified provider scheduling operation |
| Release-day newsletter | `:384` | Subscriber selection + bulk-email dispatch |
| Follower-wide release alerts | `:429` | Verified follower/opt-in audience |
| Weekly performance digest | `:460` | Streaming/revenue/recommendation data query |
| Social bio update | `:791` (`BIO_UPDATE_UNAVAILABLE`) | Provider bio-update operation |
| Advertising organic amplification | `server/routes/advertising.ts` | MaxCore ads contract for amplification |
| VST native processing | `server/routes/vstBridge.ts` | Native VST host in the runtime image |

51 unavailable markers across 17 files mark this boundary.

## Reproduction

```bash
node scripts/audit/config-history.mjs summary
node scripts/audit/config-history.mjs env-defaults
node scripts/audit/config-history.mjs snapshot 89e8b6c8^ --prefix=imports/maxbooster7.5/
for d in reports/fix-all/.snapshots/ts-server-*/; do
  node scripts/audit/config-history.mjs snapshot "$d"
done
```

Outputs land in `reports/config-history/<date>/`. The tool is read-only.
