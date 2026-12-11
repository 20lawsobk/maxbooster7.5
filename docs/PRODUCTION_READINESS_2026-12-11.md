# Production Readiness Report — 2026-12-11

## Verdict

**Not certified.** The priority revenue, marketplace, social and MaxCore
awareness defects are fixed and verified by type checks, lint, focused tests, a
production build and the static endpoint audit. A browser preview of the
current client source is running on port 3000. The platform is not 100 %
production-ready. Remaining high-severity defects and missing live services are
listed in [Remaining risks](#remaining-risks).

## Scope and method

The review covered the Express API, React client, Drizzle schema, Stripe and
commerce paths, social publishers, advertising dispatch, the Beat Money Loop,
and the imported MaxCore awareness service.

Methods used:

- Source tracing from every priority page and API call to its mounted route.
- Static endpoint audit of client `/api/*` calls against 2,491 server routes.
- TypeScript checks, ESLint, focused Vitest suites and the full unit suite.
- Production build of the MaxCore API, Vite client and server bundles.
- Python byte-compilation of the changed awareness modules.
- Dependency audit (`npm audit --omit=dev --audit-level=high`).

Not run: live Postgres, Redis, Stripe, OAuth providers, a live MaxCore process,
browser end-to-end tests, load or stress tests, accessibility scans,
cross-browser and cross-device tests. Those require services and credentials
that are not present in this environment.

## Fixed defects

### Money path: beat marketplace and storefront

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| MP-01 | Critical | The card, checkout and discovery feed each had their own license multiplier table. `exclusive` was 20×, 5× and 10× in different places. | Added `shared/marketplaceLicenses.ts` as the single catalog. Storage, discovery, detail and cart all use it. |
| MP-02 | Critical | The client offered `unlimited`, but the server catalog had only `basic`, `premium`, `exclusive`. Every Unlimited purchase returned 400. | The shared catalog now includes all four licenses, so the server accepts the license the card shows. |
| MP-03 | High | `initiatePurchase` could only use tier rows when `hasLicenseTiers` was set, but `getBeatListing` never returned that flag. Seller tier prices and discounts were unreachable. | `getBeatListing` returns `hasLicenseTiers`, `licenseTiers` and resolved `licenses`. Checkout uses the tier rows and validates the unit price. |
| MP-04 | High | Public producer listings called `getBeatListings({ userId })`, which skipped the published filter. Drafts and hidden inventory were public. A draft ID could also be bought. | Added `publishedOnly` for public producer reads and a published check in `initiatePurchase`. |
| MP-05 | High | `getStorefrontListings` overwrote the real discount columns with stale metadata. The storefront showed full price while checkout charged the discount. | Listing columns now win; metadata is only a legacy fallback. |
| MP-06 | Medium | The route built `bpmMin`/`bpmMax`/`priceMin`/`priceMax` but passed names the service did not read. Cache keys also omitted the filters. | Mapped and validated the filters into the service, added BPM range and tag predicates, and put every filter in the cache key. |
| MP-07 | Medium | Producer "traffic sources" were fixed percentages of totals, not measurements. | Replaced with counts from `beat_interactions`, grouped by source. |
| MP-08 | Medium | Producer reads ran one tier query per listing and returned an unbounded catalog. | One batched `inArray` tier query and a paginated producer feed. |
| MP-09 | Medium | Discount input accepted 100 % and invalid dates; cart preview accepted items that checkout would reject. | Zod-style validation for 1–99 % and a future date; preview returns 409 with unavailable IDs. |

### Social media and advertising

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| SOC-01 | High | Meta OAuth requested `pages_manage_engagement` but not `pages_manage_posts`. Facebook Page posts failed after a successful connection. | Added `pages_manage_posts` to the Meta scope. Existing users must reconnect. |
| SOC-02 | High | TikTok used the retired `share/video/upload` endpoint, and production requested only `user.info.basic`. | Switched to the Content Posting API (`/v2/post/publish/video/init/`) with Bearer auth and added publish scopes. |
| SOC-03 | High | LinkedIn called `/v2/me`, which the granted `openid profile` scopes do not authorize. | Uses the stored `platformUserId` (`sub`), falling back to `/v2/userinfo`. |
| SOC-04 | High | The ad builder offered Spotify and YouTube, but the publisher cannot post to them. Activation always ended at `postsCreated: 0`. | Removed the unsupported choices and reject unsupported campaign platforms with a 400 that names the supported set. |
| SOC-05 | High | An empty or past schedule time was replaced with `new Date()`, so "Schedule" could publish immediately. | Client requires a time at least one minute ahead; server rejects earlier times. |
| SOC-06 | Medium | Calendar update wrote any status string, including `completed` and `failed`. | Allowlist is `draft` or `scheduled`; bulk edits may only return posts to `draft`. |
| SOC-07 | Medium | Instagram video publish ran even when processing never reached `FINISHED`. | Polling now throws a clear timeout error instead of publishing an unfinished container. |
| SOC-08 | Medium | Threads always declared media as `IMAGE`. | Chooses `VIDEO`/`video_url` for video files. |
| SOC-09 | Medium | `publishContent` returned fabricated `simulated-…` post IDs when no user was supplied. | Returns a failure result instead. |
| SOC-10 | Medium | A metrics database failure returned HTTP 200 with zeroes. | Returns 503 with `metrics_unavailable` so the UI can show an error. |
| SOC-11 | Medium | Facebook follower count was initialized to zero and never assigned. | Reads `followers_count`/`fan_count` from the selected Page. |

### MaxCore awareness

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| AW-01 | Blocker | Every configured source was policy-blocked and search discovery needs an operator key. No snapshot could be built, so every generation endpoint returned 503, including the Beat Money Loop. | Restored the always-available official public adapters (`apple_charts`, `deezer_charts`, `mastodon_public_trends`) in `configured_sources()`. No blocked platform scraping was enabled. |
| AW-02 | High | The proxy injected `user_id`/`userId` into every POST body. `profile-discover` uses `extra: forbid`, so it always returned 422. | Identity stays in `X-MaxCore-User-Id` for that endpoint. |
| AW-03 | High | The public context route returned the admin's connected-account metrics and mentions to any logged-in user. | Connected-account context is included only when the trusted caller asks for it. The public proxy sets that flag only for admins. |
| AW-04 | High | `POST /api/awareness/unified/admin/refresh` existed in Python but was not mounted in Node, so the admin Refresh button could only re-read status. | Mounted the route with admin auth and a 60 s deadline; the panel now starts a real scan. |
| AW-05 | Medium | The admin panel rejected `native_crawl.reason: null`, which is the valid state when a source becomes authorized. | Accepts `null` and renders the authorized state. |
| AW-06 | Medium | The default benchmark reference claimed independent verification without any network check. | `metadata_verified` is now false for the built-in reference. |
| AW-07 | Medium | `MaxCoreAIClient.get()` referenced an undeclared `ownerId`, threw, and returned `null` for every successful GET. | Added the optional `ownerId` parameter. |

### Beat Money Loop

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| ML-01 | High | `run-now` returned 202 before the cluster advisory lock and pending row existed. A second replica could report "started" for a rejected cycle. | The service exposes an `onClaimed` handshake. The route waits up to 15 s and returns 409 when the claim fails. |
| ML-02 | High | The listing transaction committed before the cycle row stored `beatId`. A crash left a purchasable beat that no cycle referenced. | The cycle row is updated in the same transaction, and the listing metadata stores `cycleId`. |
| ML-03 | High | A transient social dispatch failure permanently lost the beat's only promotion. | The same campaign is retried twice (2 s, then 5 s). A partial post is never retried. |
| ML-04 | Blocker | The loop requested a 180 s beat at 44.1 kHz. MaxCore's render budget is 44,100 × 120 frames, so every `/generate/audio` call returned HTTP 422 ("Audio exceeds the sample-frame budget"). 158 of 227 live cycles failed this way or on a stale awareness snapshot. | Added `shared/maxcoreAudioBudget.ts`. The chart-topper target stays 180 s, then is clamped to the 120 s budget at 44.1 kHz. Restored release mastering (`mastering: "streaming"`) and chart-ready production direction. |

### Dependency security

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| SEC-01 | High | ExcelJS pulled `unzipper <= 0.12.3`, which has a zip-slip arbitrary write advisory. | Added an npm override to `unzipper ^0.12.5`. `npm audit` now reports 0 vulnerabilities. ExcelJS write/load round-trip was verified. |

### Preview and route access

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| UI-01 | High | `vite.config.ts` set `allowedHosts: true`, so the dev server answered any Host header. A malicious site could reach it through DNS rebinding. | The allowed hosts come from `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` plus `localhost` and `127.0.0.1`. The preview hostname returns 200; an unknown host returns 403. |
| UI-02 | High | Protected pages mounted while the session check was unresolved. The marketplace fired data calls, showed JSON parse errors, and rendered signed-in chrome with a false "Sign Out" before the user was known. | `App.tsx` holds protected routes on a "Verifying your session" panel until the check completes. Public landing, login and storefront pages stay available. |

## Local preview

The preview runs the client from the repo root with `npx vite --config
vite.config.ts --host 0.0.0.0 --port 3000`. The port-3000 preview hostname is
allowlisted for that process. The landing page renders from current source and
the protected-route gate replaces the signed-in shell when the API is absent.

The preview is client-only. It has no API server, database, Stripe keys or
MaxCore process, so sign-in and data pages cannot complete. It proves layout,
routing and access gating, not end-to-end function.

## Live runtime check

The full app was started from the repo root on port 3000 against the live Neon
database (318 tables), local PDIM and local MaxCore. The preview serves the
current source and the real API on the same origin.

| Check | Result |
|---|---|
| `/api/health` | 200. |
| Admin login | 200 with the account email and supplied password. |
| `/api/auth/me` | Admin user returned. |
| `/api/awareness/unified/status` | `ready=true`, `snapshot_ready=true`, 6 configured sources. |
| `/api/social/platforms` | 200, 9 platforms. |
| `/api/admin/beat-money-loop/status` | 200. 227 cycles: 69 success, 158 failed, 0 revenue. |
| MaxCore `/api/health` | 200, but `model_loaded=false`; the learned model is not present. The parametric audio renderer is separate. |
| Fresh beat cycle after ML-04 | Not run. This is still required to prove audio, listing and promotion end to end. |

## Verification results

| Check | Result | Notes |
|---|---|---|
| `npm run check` | Pass | Server and client TypeScript configs. |
| `npm run lint` | Pass | ESLint, errors only. |
| `node scripts/audit-endpoints.mjs --static` | Pass | 2,491 routes, 1,203 calls, 936 matched, 0 unmatched, 12 dynamic resolved, 16 unverified-generic. The two remaining generic wrappers were traced to mounted `/api/generate/*` routes. |
| `npm run build` | Pass | MaxCore API, Vite client, precompressed assets and server bundles. The first attempt failed because subsystem `node_modules` were absent; after installing the locked pnpm trees it completed. |
| Focused Vitest | Pass | 76 tests across license pricing, awareness HTTP boundary and required-awareness dependency. 31 earlier marketplace/awareness tests also passed. |
| Full unit suite | Partial | 3,348 passed, 25 failed, 27 skipped (3,400 total). 13 failures are a module-resolution effect of installing the pnpm subsystem trees: `account-analytics-proxy` and `awareness-proxy-independence` pass 20/20 when those trees are moved aside. The other 12 need ffmpeg/ffprobe, Nix, PostgreSQL, a browser or the local SFU. |
| Python compile | Pass | `sources.py`, `profile_observatory.py`, `server.py`. Python runtime tests were not run: system Python has no NumPy. |
| `npm audit --omit=dev --audit-level=high` | Pass | 0 vulnerabilities after the `unzipper` override. |
| Storefront/marketplace route tests | Pass | 8 Node tests plus the page-contract suite. |
| Preview access check | Pass | `GET /` = 200 with the preview Host header; an unknown Host = 403. The landing page rendered in the browser. |
| Page access policy | Pass | 3/3 tests after the route gate. |
| MaxCore audio budget | Pass | 4/4 tests. The 180 s chart target clamps to 120 s at 44.1 kHz; 48 kHz clamps further. |

## Remaining risks

These are known and were not fixed in this pass. They block a 100 % claim.

1. **High — Promotion can still be lost after retries.** Render failures (ffmpeg,
   storage) return before dispatch, and two failed dispatch attempts end the
   cycle at `awaiting_sale`. A persisted retry job and a separate "promoted"
   state are still needed.
2. **High — Platform awareness approval is still a dead end.** Admin approval
   writes review entries but does not create the authorization record that
   `_authorized_source_ids()` requires. YouTube, Meta, X and the other platform
   feeds stay blocked by design until an operator supplies a reviewed record.
   The new Apple/Deezer/Mastodon baseline keeps awareness and generation alive.
3. **Medium — Awareness receipt content is dropped.** `prepareGenerationAwareness`
   sends the receipt under `awareness`, but the Python conditioning parser reads
   specific keys. The snapshot is validated, then its text is not used. Align
   the contract and add a shape test.
4. **Medium — The awareness gate is bypassable.** Some content callers use
   `maxCoreControlTransport` directly and skip `prepareGenerationAwareness`.
   Route every generation call through one helper.
5. **Medium — Beat loop health score and history.** `awaiting_sale` counts as a
   success even when no post went out. `analyseRecentCycles` scans the whole
   table on every health request. `nextRunAt` is a naive timestamp and can drift
   outside UTC. Add a promotion rate, a bounded window and `timestamptz`.
6. **Medium — Beat price discovery ratchets down.** The median includes the
   loop's own listings, and the undercut applies repeatedly with no download
   signal. Exclude loop inventory and persist a reference price.
7. **Medium — Connected-account context is still global.** The trusted
   generation path includes the admin's context for every user's request. The
   data is not returned to the user, but it is not per-user. Per-user context
   storage is the correct fix.
8. **Medium — Post-boot social status blocks the page.** The first
   `/api/social/platforms` request after a deploy can await provider sync for
   every platform. Return stored data and refresh in the background.
9. **Low — Producer dashboard changes are hardcoded.** `viewsChange` and
   `playsChange` are always 0. Views and plays are not stored historically.
10. **Low — Beat loop operation.** Auto-chained cycles are recorded as
    `manual`; the DB heartbeat never re-arms after one transient failure; the
    failure message can say "Social promotion not posted" when promotion never
    ran. These are correctness and operability gaps, not blockers.
11. **Environment — No live end-to-end proof.** Stripe checkout, webhook
    completion, OAuth connections, live Postgres queries and live MaxCore
    generation were not executed. A staging run with real (test-mode) keys is
    required before launch.
12. **Environment — Validation gaps.** No load, stress, security penetration,
    accessibility, cross-browser or cross-device test was run. The repository
    has harnesses for these, but they need services and browsers. The running
    preview is client-only and cannot exercise API, database or AI paths.

## Production certification

**Withheld.** The revenue path, marketplace licensing, storefront discount
display, social scheduling and awareness startup are materially better and
verified. Certification requires closing the two high-severity items above
(promotion retry and awareness authorization) and a live staging run that
proves Stripe, OAuth, Postgres and MaxCore generation end to end.
