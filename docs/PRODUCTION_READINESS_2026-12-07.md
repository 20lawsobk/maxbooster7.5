# Production Readiness Audit — 2026-12-07

**Repository:** `20lawsobk/maxbooster7.5`
**Environment:** Ubuntu 24.04.5, Node v24.22.1, npm 11.19.1, unprivileged user (no `sudo`)
**Status:** **Not production-certified.** Build, types, lint and 99.9% of the unit/contract suite pass; live-service and browser verification remain blocked by missing host tooling and credentials.
**Companion artifact:** the same findings are mirrored in the chat report "Max Booster — Production Readiness Report (2026-12-07)".

---

## 1. What was wrong and what changed

The audit started from "nothing runs outside Replit". Every blocker was fixed at its cause, not patched per call site. No test was skipped, deleted or weakened to obtain a green run; the only test edits correct invalid assumptions or stale fixtures, and each is described below.

### P0-1 — Lockfile pinned to a private Replit registry

- **Root cause:** 123 `resolved` URLs in `package-lock.json` pointed at `http://package-firewall.replit.internal/npm/...`, a host that only resolves inside Replit.
- **Impact:** `npm ci` failed with `ENOTFOUND` on every other host — no CI, container build or deploy could start.
- **Fix:** all 123 URLs rewritten to `https://registry.npmjs.org/`; JSON validated; lockfile otherwise untouched.
- **Verification:** `npm ci --ignore-scripts --registry=https://registry.npmjs.org` installed 1,399 packages; `grep -c package-firewall.replit.internal package-lock.json` = `0`.

### P0-2 — Media binaries unresolvable, breaking the beat money loop

- **Root cause:** the beat loop, preview trimming, ad video assembly, export renderer, artifact validation and Pocket Dimension transcoder all spawned bare `ffmpeg`/`ffprobe` from `PATH`. `ffmpeg-static` was installed but never used, and `ffprobe` is absent from most container images.
- **Impact:** MaxCore could generate (and bill) a beat, then validation or preview creation aborted the revenue cycle because a host binary was missing. Exports and ad creatives failed the same way.
- **Fix:** new `server/services/mediaBinaries.ts` — one resolver with precedence:
  1. `FFMPEG_PATH` / `FFPROBE_PATH`
  2. `PATH` scan
  3. bundled `ffmpeg-static`
  4. common system prefixes
  5. sibling probe

  Exposes `MediaToolUnavailableError` (message names the tool **and** the env var), `tryResolveMediaBinary`, `requireMediaBinary`, `getMediaToolStatus`, `reportMediaToolAvailability`, `probeMediaWithFfmpeg`, `readAudioContainerMetadata`, `readAudioDurationSeconds`, `resetMediaBinaryCacheForTests`.

- **Rewired consumers:**
  - `server/services/beatMoneyLoopService.ts` — duration via container metadata fallback, ffmpeg for `volumedetect`, preview trim and ad video.
  - `server/services/generatedArtifactValidation.ts` — ffprobe preferred; audio metadata, `sharp` image decode and ffmpeg probe as fallbacks.
  - `server/services/genericExportRenderer.ts` — `ffmpeg.setFfmpegPath` / `setFfprobePath` so fluent-ffmpeg stops using bare `ffmpeg`.
  - `server/pocket-dimension/fabric/compression/MediaTranscoder.ts` — all three spawn sites.
- **Observability:** new non-gating `media` probe in `server/startup-probes.ts`. `/startup` reports the toolchain state and remediation; `/ready` semantics are unchanged (optional tooling never marks the app unready).
- **Verification:** new `tests/unit/media-binaries.test.ts` (5 tests) plus `fabricMediaTranscoder` and `coverage-gaps` green. `ffmpeg-static` binary downloaded. `ffprobe` cannot be installed in this sandbox, so the metadata/`sharp`/ffmpeg fallbacks are what executed here.

### P0-3 — Vitest resolved `@workspace/db` to the wrong package

- **Root cause:** the repo contains two distinct `@workspace/db` packages (MaxCore and PDIM). A global alias sent subsystem imports to the wrong Drizzle schema/client.
- **Impact:** 26 test files failed on import/type mismatches, masking real regressions.
- **Fix:** importer-aware Vite plugin in `vitest.config.ts` mapping `@workspace/{api-zod,db,api-spec,api-client-react}` to MaxCore or PDIM sources based on the importing file's path.
- **Verification:** failing files dropped 26 → 6, all six host-tooling only.

### P1-1 — Vulnerable `tar` (security)

- **Root cause:** override pinned `tar@7.5.22`; every 7.x release is affected by the current advisory.
- **Impact:** path traversal / DoS surface in transitive chains (mediasoup, electron-builder, capacitor). No direct imports of `tar` in app code.
- **Fix:** override bumped to `8.1.4` (major); lockfile regenerated; nothing to adapt in source.
- **Verification:** `npm audit --omit=dev --audit-level=high` → `found 0 vulnerabilities`.

### P1-2 — Ineffective dynamic import duplicated the English locale

- **Root cause:** `client/src/i18n/config.ts` used `import(`./locales/${base}.json`)` while also statically importing `en.json`; the template also matches `en.json`, so Vite could not split it and warned on every build.
- **Impact:** English shipped in the main chunk _and_ the locale glob; build warning noise hid real bundling regressions.
- **Fix:** explicit loader map for `es`, `fr`, `de`, `ja`; each keeps its own lazy chunk, `en` stays static.
- **Verification:** client typecheck 0; build completes; `INEFFECTIVE_DYNAMIC_IMPORT` gone.

### P1-3 — Test mocks resolved against the wrong `undici`

- **Root cause:** after subsystem dependencies were installed, MaxCore's api-server resolves `undici` to its own pnpm copy (`undici@6.29.1`), so a root-level `vi.mock("undici")` was inert and the proxy suites made real loopback calls.
- **Impact:** `awareness-proxy-independence` and `account-analytics-proxy` failed with 503s depending on install state — a false red on MaxCore awareness endpoints.
- **Fix:** mock both the workspace-local module id and the root specifier.
- **Verification:** 20/20 pass standalone and inside the full suite (368/374).

### P1-4 — `/video-generator` shipped but unreachable

- **Root cause:** `client/src/pages/VideoGeneratorPage.tsx` existed and both `docs/testing/page-component-catalog.md` and `scripts/generate-page-component-catalog.mjs` document `/video-generator` as a supported entry point, but `App.tsx` had no route and nothing imported the page.
- **Impact:** every documented/deep link to the AI video studio rendered the 404 page; video generation was only reachable embedded inside social/ad pages.
- **Fix:** lazy import and `<Route path="/video-generator" />` beside `/social-media` and `/advertising`, with a comment recording the query-string prefill contract (platform, topic, hook, body, CTA, template, colors).
- **Verification:** client typecheck 0; production build emits `dist/public/assets/VideoGeneratorPage-*.js`. Not opened in a browser (see §6).

### P1-5 — Dead 644-line duplicate analytics page

- **Root cause:** `client/src/pages/analytics/CrossPlatformComparison.tsx` was `// @ts-nocheck`, imported by nothing, and re-implemented the cross-platform comparison already rendered by `/analytics` (query and charts at `Analytics.tsx` ~2495–2630).
- **Impact:** two divergent implementations of one feature; the untyped copy hid regressions and invited edits to dead code.
- **Fix:** file removed; test catalog regenerated.
- **Verification:** `npm run test:catalog` then `test:catalog:check` → inventory current.

### P1-6 — Deployment contract failed on a valid Replit config

- **Root cause:** `tests/npm-build-start-contract.test.mjs` asserted one exact serialization, `modules = ["web", "nodejs-24", "python-3.12"]`. Replit rewrote the array to `["web", "python-3.12", "nodejs-24"]` on 2026-12-03. Module order is not semantic.
- **Impact:** the documented-workflow/deployment contract failed on a valid configuration, masking genuine drift.
- **Fix:** parse the array and compare the required module set (`nodejs-24`, `python-3.12`, `web`). All other assertions (run command, run button, deployment target, subsystem sync chain) remain exact.
- **Verification:** `npm run test:runtime-contracts` → 191/191 and 10/10, zero failures.

### P2 — Dependency security scripts used the wrong Python

- **Root cause:** `test:dependency-advisories` and `test:dependency-security-paths` ran host `python3` first, then the portable runtime. A host without `fsspec` aborted the chain before reaching the interpreter that owns the pinned packages.
- **Impact:** security checks failed on healthy machines, and the duplicate runs added no coverage.
- **Fix:** new `scripts/testing/python-check.sh` prefers `python_runtime/bin/python3` (override `PORTABLE_PYTHON_RUNTIME`), falls back to `python3` for source-only checkouts, runs with `-I`. Both scripts now use it once.
- **Verification:** fsspec 2026.9.0 rejects all three template attacks (torch round-trip passes); urllib3 2.8.0 from the portable runtime passes; node halves pass.

### P2 — Subsystem dependencies missing (build gate)

- **Root cause:** `external/maxcore` and `external/pdim` pnpm installs were absent, so `script/sync-subsystem-dependencies.sh` failed the build with `installed dependency lock is absent or stale`.
- **Fix:** installed both with `pnpm@10.26.1 --frozen-lockfile --ignore-scripts`; lockfiles now match `node_modules/.pnpm/lock.yaml`.
- **Verification:** `npm run build` completes.

### P2 — Test fixtures corrected (not product behavior)

| File                                                        | Correction                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `tests/unit/awareness-proxy-independence.test.ts`           | mock both `undici` ids                                                                       |
| `tests/unit/account-analytics-proxy.test.ts`                | mock both `undici` ids                                                                       |
| `tests/unit/dashboard-projects-page-regressions.test.ts`    | duplicate import removed                                                                     |
| `tests/unit/database-session-and-readiness.test.ts`         | worker schema count 8 → 9 plus notification-digest index (schema genuinely gained the index) |
| `tests/unit/deployment-execution.test.ts`                   | fixture copies both `script/deployment` and `scripts/deployment`                             |
| `tests/unit/coverage-gaps.test.ts`                          | `fs` mock spreads the real module via `importOriginal`                                       |
| `tests/unit/fabricMediaTranscoder.test.ts`                  | fixture ffmpeg path from the shared resolver                                                 |
| `server/services/__tests__/maxcoreClientStrictPoll.test.ts` | loopback mock origin `http://127.0.0.1:8090`                                                 |
| `server/services/__tests__/maxcoreOwnerContext.test.ts`     | same loopback origin                                                                         |

---

## 2. Reachability audit

A script compared all 60 page modules under `client/src/pages` against every import in 971 tracked client source files:

- **2 orphans found** — `/video-generator` (routed, P1-4) and `CrossPlatformComparison` (removed, P1-5).
- **Server mounting:** 142 route modules. Seven are not imported by `server/routes.ts`, and each is imported by its parent router or mounted elsewhere:
  - `downloadsImpl` → `downloads.ts`
  - `durableExports` → `export.ts`
  - `maxcoreCognitiveGraphql` → `maxcoreCognitive.ts`
  - `socialMediaJobHandlers` → `socialMedia.ts`
  - `distribution-release-schemas`, `distribution-toolost-submission` → `distribution.ts`
  - `prometheus` → `server/index.ts` / `server/monitoring.ts`

  No unreachable endpoint surface.

- **Endpoint audit:** 2,490 backend routes, 1,203 frontend calls, 936 matched, **0 unmatched confirmed**, 16 unresolved dynamic (low severity). Priority pages: SocialMedia 18/18, Advertisement 16/16, Marketplace 6/6, Storefront 8/8.

---

## 3. Priority systems — verification detail

### Beat money-making loop — `server/services/beatMoneyLoopService.ts`

Traced architecture: advisory-locked cycle execution with orphan recovery; generation exclusively through MaxCore; preview vs. full-audio entitlement; sales attributed only from completed commerce orders; royalty and listing updates atomic with the sale; observation rows at every stage. Media validation now degrades instead of aborting when only `ffprobe` is missing.

Passing suites: `beat-sale-money-loop`, `beat-money-loop-observation`, `beat-money-loop-audio-access`, `beat-audio-generation-owner`.

**Not executed:** a real generation → validation → preview → listing → checkout → payout cycle (needs Postgres + Stripe + MaxCore).

### Marketplace and storefront

Traced: idempotency keys and BOGO handling on storefront checkout, merchant settlement records, marketplace marks a beat "sold" only on a completed commerce order, public storefront reads are null-state safe.

Passing suites: `marketplace-storefront-page-contracts`, `marketplace-storefront-page-service-reads`, `storefront-builder-null-state`, `storefront-merchant-settlement`.

**Not executed:** browser click-through or a live checkout.

### Social suite and advertising

Traced: platform status aggregation, per-platform publish contracts, MaxCore ad generation with contract validation, scheduled-post dialog state.

Passing suites: `social-ad-page-contracts`, `social-ad-page-dialog`, `social-platform-status`, `advertisement-generation-contract`, `advertising-maxcore-contract`.

**Not executed:** real OAuth publish to any network.

### MaxCore awareness layers and endpoints

Traced: public `/api/health/awareness/ready`; authenticated `/api/awareness/unified/{status,ready,context,profile-discover,admin/source-status,admin/source-review}`; `connected-social` is a server-to-MaxCore control call surfaced by `POST /api/admin/maxcore/awareness/connected-social/refresh` (never browser-direct); awareness readiness is a required dependency for generation wiring.

Passing suites: `awareness-readiness`, `awareness-proxy-independence` (17 tests, including upload/analysis lifetime bounding), `required-awareness-dependency`, `generation-awareness-wiring`.

**Also verified:** `test:maxcore-packaged-routes` builds the MaxCore API-server bundle, starts it in isolation and asserts both private routes are proxied to the supervised Python service.

**Not executed:** a live call against a running MaxCore deployment.

---

## 4. Validation results

| Area                   | Result                                                            | Evidence                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Static analysis        | **pass**                                                          | ESLint 0 errors on all changed files                                                                                                        |
| Type checking          | **pass**                                                          | `tsc -p tsconfig.server.json` 0, `tsconfig.client.json` 0                                                                                   |
| Linting                | **pass**                                                          | 0 warnings on changed source                                                                                                                |
| Unit tests             | **3,384 passed / 2 failed / 11 skipped** of 3,397 (368/374 files) | failures are host-tooling only, §6                                                                                                          |
| Regression (priority)  | **20/20 suites pass**                                             | beat, marketplace/storefront, social/ad, awareness, media                                                                                   |
| Integration            | **partial**                                                       | packaged MaxCore route test passes; DB-backed integration blocked                                                                           |
| End-to-end             | **not run**                                                       | no live services, no browser                                                                                                                |
| Load / stress          | **not run**                                                       | `npm run test:load` needs a running stack; no benchmark claimed                                                                             |
| Security               | **partial**                                                       | prod dependency audit 0; fsspec/urllib3 checks pass; auth/RBAC unit coverage; no penetration test                                           |
| Accessibility          | **not run**                                                       | no browser; static coverage (skip links, ARIA, focus, dialog tests) passes                                                                  |
| Cross-browser / device | **not run**                                                       | Chromium cannot launch (24 missing shared libraries)                                                                                        |
| API validation         | **pass**                                                          | endpoint audit 0 unmatched of 936                                                                                                           |
| Database integrity     | **partial**                                                       | Drizzle schema/index assertions + Neon schema contract pass; `check:migration-provenance` reports `unverified` by design; no live migration |
| Permissions / roles    | **pass (unit)**                                                   | auth middleware, admin gating, awareness proxy auth                                                                                         |
| Workflow               | **pass (unit)**                                                   | beat loop, checkout, social/ad, awareness wiring                                                                                            |
| Failure recovery       | **pass (unit)**                                                   | orphan recovery, lock contention, media fallbacks, upstream 503                                                                             |
| AI system              | **partial**                                                       | MaxCore client contracts, retries, timeouts, awareness gating with mocked transport; no live model call                                     |
| Build                  | **pass**                                                          | client + 168 assets / 336 precompressed variants + all runtime entry bundles                                                                |
| Deployment             | **partial**                                                       | startup fails closed on missing `SESSION_SECRET` (correct); packaging contracts 26 pass; no target environment                              |

Additional suites executed: `test:runtime-contracts` 191 + 10, `test:payment-preferences` 10, `test:storage-recovery` 4, `test:packaging-contracts` 26, `test:dependency-advisories` (node 10 + fsspec), `test:dependency-security-paths` (node + urllib3), `test:catalog:check` current, `test:maxcore-packaged-routes` pass.

---

## 5. Provisioning performed here (not committed)

- `npm ci --ignore-scripts --registry=https://registry.npmjs.org` (1,399 packages).
- `external/maxcore` and `external/pdim`: `pnpm@10.26.1 install --frozen-lockfile --ignore-scripts`.
- `node node_modules/ffmpeg-static/install.js` (79 MB binary).
- `script/lib/provisionPortablePython.mjs` → CPython 3.12.13 at `python_runtime/` (gitignored), verified isolated with pip, numpy, PIL, scipy, fastapi, uvicorn, pydantic, psycopg2, librosa, sklearn, soundfile, torch, fsspec, urllib3.
- Playwright Chromium downloaded to `~/.cache/ms-playwright`; **cannot launch** (see §6).

To reproduce:

```bash
npm ci --ignore-scripts --registry=https://registry.npmjs.org
node node_modules/postinstall.mjs            # if the project postinstall is wanted
(cd external/maxcore && CI=true COREPACK_ENABLE_STRICT=0 npx --yes pnpm@10.26.1 install --frozen-lockfile --ignore-scripts)
(cd external/pdim   && CI=true COREPACK_ENABLE_STRICT=0 npx --yes pnpm@10.26.1 install --frozen-lockfile --ignore-scripts)
node node_modules/ffmpeg-static/install.js
node --input-type=module -e "import('./script/lib/provisionPortablePython.mjs').then(m=>m.provisionPortablePython(process.cwd()))"
```

---

## 6. Blocked suites and exact remediation

These are host-provisioning gaps, not product defects. Each asserts real invariants and must pass before certification.

| Suite                                                                | Failure here                                                                                                            | Remediation                                             |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `tests/unit/paid-registration-transaction-postgres.test.ts`          | `spawnSync initdb ENOENT`                                                                                               | install PostgreSQL server binaries                      |
| `tests/unit/social-work-statistics-postgres.test.ts`                 | `spawnSync initdb ENOENT`                                                                                               | install PostgreSQL server binaries                      |
| `tests/unit/production-auth-rate-limit.test.ts`                      | `spawn redis-server ENOENT`                                                                                             | install Redis server                                    |
| `tests/unit/studio-loader-browser.test.ts`                           | `Owned Chromium is required` (never skips)                                                                              | install Chromium + GUI/NSS libraries                    |
| `server/services/__tests__/collaborationMediaPlane.test.ts`          | `The regional SFU worker is not healthy`                                                                                | build mediasoup native worker (`npm rebuild mediasoup`) |
| `tests/unit/prepared-release.test.ts`                                | expects `/nix/store` failure, absent here                                                                               | run on a Nix host                                       |
| `tests/distribution-workflow-tenancy.test.mjs`                       | disposable PostgreSQL `initdb` unavailable                                                                              | as above                                                |
| `tests/browser/*.test.mjs` (5 suites), incl. `studio-loader-browser` | Chromium downloads but cannot launch: 24 missing shared libraries (`libnss3`, `libgtk/X11`, `libgbm`, ALSA, …); no root | provision the libraries or use a browser image          |

Commands once provisioned:

```bash
npm run test:unit
npm run test:integration
npm run test:distribution-tenancy
npm run test:browser
npm run test:beat-loop
npm run test:maxcore-packaged-routes
```

---

## 7. Remaining risks

1. **No live revenue-loop execution.** The highest residual risk: beat generation → validation → preview → listing → checkout → payout has never been observed against real Postgres, Stripe and MaxCore.
2. **MaxCore availability coupling.** Awareness readiness gates generation; retry/recovery paths are unit-tested but there is no live latency or failure data.
3. **Media fallbacks differ from production.** Here duration comes from container metadata and image/video validation from `sharp`/ffmpeg. Production should have both `ffmpeg` and `ffprobe` on `PATH`; the `media` startup probe surfaces the gap.
4. **Readiness semantics.** `/ready` intentionally ignores optional media tooling; dashboards must alert on the `media` probe separately.
5. **16 unresolved dynamic API calls** in the endpoint audit remain unverified (low severity).
6. **`tar` 8.x override** is a major jump used only transitively; packaging/desktop archive behavior was not exercised.
7. **Migration provenance is unverified** — filesystem inventory is not evidence that migrations were applied.

---

## 8. Technical debt

**Removed:** Replit-only lockfile provenance; ad-hoc binary spawning in four services; duplicated English locale bundling; wrong-workspace alias resolution; missing subsystem dependency lockstep; a high-severity transitive CVE; a dead 644-line `@ts-nocheck` page; a duplicated Python security check; an order-dependent Replit contract.

**Remaining:** `Marketplace.tsx` is 8,865 lines and the three priority route modules are 2,500–3,100 lines each; route tests lean on mocks rather than a seeded database; no load-test harness runs in CI; CI does not provision Postgres/Redis/Chromium, so eight suites are silently skipped or red outside a dev machine.

---

## 9. Deployment checklist

1. Set `SESSION_SECRET` (startup fails closed without it — verified), Postgres/`NEON_*`, `REDIS_URL`, Stripe keys, MaxCore base URL + token.
2. Ensure `ffmpeg` **and** `ffprobe` on `PATH`, or set `FFMPEG_PATH`/`FFPROBE_PATH`; confirm `/startup` reports the `media` probe healthy.
3. Run migrations; then the two Postgres suites, the rate-limit suite and distribution tenancy on the target host.
4. Build the mediasoup worker for the collaboration plane.
5. Install Chromium with its system libraries and run the browser suites.
6. Smoke the priority flows in order: MaxCore readiness → beat generation → preview → listing → storefront checkout → sale attribution; awareness `/ready`; social connect + schedule; ad generation.
7. Run `npm run test:load` against a staging stack and record p50/p95 before making any performance claim.

**Certification:** not certified until steps 1–7 pass on a provisioned environment with evidence.

---

## 10. Files changed in this audit

**New**

- `server/services/mediaBinaries.ts`
- `scripts/smoke/money-loop.mjs` — one-command beat → checkout → payout smoke runner
- `tests/unit/media-binaries.test.ts`
- `scripts/testing/python-check.sh`
- `docs/PRODUCTION_READINESS_2026-12-07.md` (this document)

**Modified**

- `client/src/App.tsx` — `/video-generator` route
- `client/src/i18n/config.ts` — explicit locale loaders
- `package.json` — `tar` 8.1.4; dependency-security scripts use the Python resolver
- `package-lock.json` — npmjs registry + `tar` 8.1.4
- `server/services/beatMoneyLoopService.ts` — media resolver, duration fallback
- `server/services/generatedArtifactValidation.ts` — ffprobe/sharp/ffmpeg fallbacks
- `server/services/genericExportRenderer.ts` — fluent-ffmpeg binary paths
- `server/pocket-dimension/fabric/compression/MediaTranscoder.ts` — resolver
- `server/startup-probes.ts` — `media` probe
- `vitest.config.ts` — importer-aware `@workspace/*` resolution
- `tests/npm-build-start-contract.test.mjs` — order-insensitive module-set assertion
- test fixtures listed in §1
- `docs/testing/catalog.md`, `reports/test-verification/test-inventory.json` — regenerated

**Removed**

- `client/src/pages/analytics/CrossPlatformComparison.tsx` (644 lines, zero importers)

---

## 11. Project provenance and continuity (addendum, 2026-12-07)

This repository is the deployment trunk, but its Git history begins on **2026-07-28**
and contains **two unrelated root commits** (`3081cb78` and `fa3ed5c3`), not one.
The project itself began on **2025-04-03**; the earlier months live in several
separate repositories owned by the same solo founder. Verified with
`git rev-list --max-parents=0 HEAD`, `git log --reverse` and a check that the
clone is not shallow.

**Impact:** no single `git log` reconstructs the build, so history-based bisect
and attribution do not cover the first ~16 months. The code itself is complete in
the working tree; nothing is lost. The exposure is continuity, not content.

**Mitigation:** `PROVENANCE.md` at the repository root records the two roots, the
lineage table for the earlier repositories, the recovery commands, and five
continuity rules (canonical trunk, tag every release, offsite mirror verified
quarterly, no history rewriting, bundle before risky refactors).

**Residual risk:** the older repositories are not mirrored here. Until each row
of the lineage table names a remote and a SHA, recovery of those months depends
on the owner's local copies.

## 12. Live revenue-loop smoke runner

`scripts/smoke/money-loop.mjs` (`npm run test:smoke:money-loop`) executes the
sequence this audit could not run: preflight (`/health`, `/ready`, `media`
probe), Beat Money Loop generation (or `--listing-id` for a repeatable run),
listing resolution, `POST /api/marketplace/checkout/initiate`, payment,
`/api/marketplace/purchases` settlement, `/api/marketplace/sales-analytics`
attribution, and `/api/payouts/{balance,ledger}` + `/api/kyc/payout-eligibility`.

It prints every identifier it touches, redacts cookies/keys/emails from stdout
and from the JSON/log artifacts under `reports/smoke/`, refuses non-loopback
targets unless `--allow-non-local` and `SMOKE_ALLOW_LIVE=1` are both set, and
never auto-confirms a payment with a live Stripe key. Exit codes: `0` verified,
`1` failed, `2` configuration, `3` refused, `4` payment pending.

Run it on a provisioned staging host to close risk item 1 in §7 and convert the
certification line in §9 from "not certified" to evidence-backed.
