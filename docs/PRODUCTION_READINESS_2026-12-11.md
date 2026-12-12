# Production Readiness Report — 2026-12-11 (final pass)

## Verdict

**Not certified. Priority systems are running end to end.**

The Beat Money Loop generated and published a real 60-second beat, the
marketplace page rendered it, and the browser played its 30-second preview.
MaxCore awareness, the social page and the advertising page respond. The
production build, both TypeScript checks, ESLint, the dependency audit and the
focused test suites pass.

Certification is withheld for two reasons that code alone cannot close:

1. The connected Meta account cannot publish: Facebook returns permission
   error `#200`, and Instagram rejects the video container. The account must be
   reconnected with `pages_read_engagement`, `pages_manage_posts` and a Page
   token.
2. No live Stripe checkout/webhook or OAuth connection flow was exercised in
   this pass. Load, stress, accessibility, cross-browser and cross-device
   suites were not run.

## Environment

- Full app on port 3000: `node --env-file=.env --import tsx server/index.ts`,
  `BEAT_DURATION_SECONDS=60`, `PDIM_PERSISTENCE=disk`, `MAXCORE_LOCAL=1`.
- Live Neon Postgres, local PDIM (`127.0.0.1:5556`), supervised local MaxCore
  Node API (`127.0.0.1:8090`) and its Python model service.
- Browser: `https://pv-b8e8fe13a9f5-agent37-081e121f-db4f-4a49-a2b1-6eaaa38b0367.freebuff.site`.

## Blockers fixed in this pass

| ID | Severity | Root cause | Fix |
|---|---|---|---|
| BML-01 | Blocker | The local MaxCore supervisor bootstrapped with `pnpm install`, but the host has no `pnpm`. Every start failed the workspace bootstrap and audio generation was unavailable. | `scripts/bootstrap-maxcore.sh` resolves `pnpm`, then `corepack pnpm`, then `npx pnpm@10.26.1`. `external/maxcore` and `external/pdim` pin `packageManager: pnpm@10.26.1`. |
| BML-02 | Blocker | MaxCore's Python renderer spawns `ffmpeg` and `ffprobe` by name. A lockfile install with scripts disabled left neither binary, so every render failed with `ENOENT`. | `ffprobe-static` is now a production dependency. `maxcoreLocalSupervisor` prepends the bundled ffmpeg and ffprobe directories to the MaxCore child `PATH`. The bootstrap installs the ffmpeg binary and verifies ffprobe. `mediaBinaries` resolves the bundled probe and no longer caches a failed lookup forever. |
| BML-03 | Blocker | Social promotion required the learned MaxCore content model. With `model_loaded=false` the caption call failed, the campaign was never dispatched, and every listing stayed unpromoted. | The loop now falls back to a factual caption built only from the persisted listing (title, genre, mood, BPM, price, URL, hashtags). It records `captionSource: deterministic_fallback` in the campaign and logs the reason. No quality or metric is invented. |
| BML-04 | High | A promotion that failed after the in-process retries was lost permanently. | Draft campaigns linked to recent `awaiting_sale` cycles are retried by the scheduler heartbeat, at most three attempts, with `promotionAttempts` persisted in campaign metadata. A successful retry clears the cycle error. |
| BML-05 | High | Every cycle undercut the previous loop listing, so prices ratcheted to the $9.99 floor with no market evidence. | `_competitivePrice` excludes listings whose metadata source is `beat-money-loop`. |
| BML-06 | High | Direct service callers of `maxCoreControlTransport` skipped `prepareGenerationAwareness`, so the awareness gate depended on which transport a caller used. | The shared transport now prepares the validated live receipt for every generation POST. The awareness endpoint itself is not a generation path, so there is no recursion. |
| BML-07 | Medium | Beat titles always inserted mood and genre, so an unspecified beat was stored as `"  Type Beat …"` with a leading double space. | The title is built from non-empty parts and whitespace is collapsed. |
| BML-08 | Medium | Listings stored no duration. The marketplace mapper read `metadata.duration`, so every card showed `0:00`. | `_createBeatRecord` reads the rendered length with the media resolver and persists `metadata.duration`. |
| SOC-12 | Medium | Instagram errors logged `processing failed: undefined` because the poll requested only `status_code` and read a field that was never requested. | The poll requests `status_code,status` and reports `ERROR`/`EXPIRED` with the provider reason. |
| MC-01 | Medium | `GET /api/generation/capabilities` used the 4-second control-plane timeout. MaxCore builds the document from live state, so the first read returned 504. | Dedicated 30-second timeout. Verified 200 through the authenticated app. |
| OPS-01 | High | `npm run build` failed from a clean checkout: subsystem locks were absent and the sync script required a globally installed pnpm 10.26.1. | The sync script uses Corepack when global pnpm is absent, checks the exact pinned version, and falls back from `--offline` to `--prefer-offline` when a tarball is missing. |
| OPS-02 | Low | Auto-chained cycles were recorded as `manual`. | `_drainQueue` records them as `schedule`. |
| UI-03 | Low | Both Meta cards spread the aggregate name, so the social page showed “Meta (Facebook + Instagram)” twice. | The normalizer keeps the per-card name (`Facebook` / `Instagram`). |
| UI-04 | Low | The social header did not wrap, so the “Create Content” button was clipped on a narrow viewport. | The header and badge row wrap; the button is full width below `sm`. |

## Live evidence

| Check | Result |
|---|---|
| Beat Money Loop cycle `eceab5bf-6ff4-4c8a-8e11-c8f8a78bd985` | `awaiting_sale` in 97,316 ms. 60 s WAV, 30 s preview, price $27.07. |
| New beat / listing | Beat `5a5ac56a-eb18-42c4-81ce-be0042411004`, listing `76f204a7-e911-49b9-8c81-1060733fbf4a`. |
| Marketplace feed | One listing after the old 30-second listing `ee093daa-…` was deleted. |
| Listing detail | Title clean, `duration: 60`, four licenses: basic, premium, unlimited, exclusive. |
| Preview audio | `Range: bytes=0-1023` returned HTTP 206. |
| Browser playback | Play control changed to “Pause preview”; player showed `0:04 / 0:30`. |
| Marketplace page | Rendered the listing with artwork, BPM, price and license cards. |
| Social page | Eight platform cards render; seven accounts report connected (three need reconnect), Spotify disconnected. |
| Advertising page | Renders the campaign studio for the signed-in admin. |
| MaxCore awareness | `ready=true`, `snapshot_ready=true`, 6 public sources, live snapshot `e6697904…`. |
| MaxCore capabilities | 200 through the authenticated proxy after the timeout fix. |
| MaxCore model | `model_loaded=false`; live text composer is ready. |
| Social dispatch | Attempted Instagram and Facebook. Facebook: permission `#200`. Instagram: container processing error. |

## Validation results

| Check | Result |
|---|---|
| `npm run check` (server + client) | Pass. |
| `npm run lint` | Pass, 0 errors. |
| `npm run build` | Pass: Vite client, 340 precompressed variants, all runtime bundles. |
| Focused Vitest (beat loop, licenses, audio budget) | 17/17 pass. |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities. |
| Host allowlist | Preview host 200; unknown host 403. |
| Ready gate | `/api/ready` 200 only after route registration. |

## Remaining risks

1. **High — Meta publishing permissions.** The connected Facebook identity
   cannot post to a Page with the current token. Reconnect with
   `pages_read_engagement`, `pages_manage_posts` and a Page access token.
   Instagram container processing also failed; the new error text names the
   provider reason on the next attempt.
2. **High — No live payment or OAuth proof.** Stripe checkout, webhook
   settlement and each provider's connect callback were not run in this pass.
3. **Medium — MaxCore trained model absent.** Live awareness generation works,
   but `model_loaded=false` and learning is `blocked_observations`. Campaign
   captions use the deterministic fallback until a candidate is loaded.
4. **Medium — Validation gaps.** No load, stress, penetration, accessibility,
   cross-browser or cross-device run.
5. **Medium — Local PDIM disk store.** This preview uses
   `PDIM_PERSISTENCE=disk` because the workspace has no bucket ID. A normal
   bucket-backed deployment must be used in production.
6. **Medium — Promoted links use `APP_URL`.** `.env` still points at an older
   preview hostname. Set the production URL before the first promoted cycle.
7. **Low — Console noise.** The PWA manifest request returns 403, and
   `/api/auth/heartbeat` / `/api/auth/refresh-token` returned 403 in one
   signed-in reload. Page data and APIs still loaded.
8. **Low — Storefront slug.** The admin storefront exists as `b-lawz-music`.
   `blawzmusic` correctly returns 404.

## Production certification

**Withheld.** The revenue loop, marketplace listing, preview playback, social
and advertising surfaces, and MaxCore awareness now work together with real
data. Closing the Meta permissions, proving Stripe and OAuth end to end, and
running the missing non-functional suites are required before a production
certification.
