---
name: First-party ad engine
description: Advertising delivery planning, measurement, tracking, attribution, and experiments are first-party code; no third-party ad SDK, pixel vendor, or paid inventory exists.
---

The ad system owns its full pipeline in this repository:

- MaxCore `ai_model/advertising/first_party.py` ranks creative × connected-profile slots (UCB1 + Wilson lower bound), enforces a daily post cap and minimum spacing, detects creative fatigue, and forecasts measured reach. Exposed at `/platform/ads/plan` and `/platform/ads/measure`.
- `server/services/advertisingEngineService.ts` is the typed boundary. Invalid or missing MaxCore output throws; there is no local planning fallback.
- `server/routes/adTracking.ts` serves signed click redirects, impression pixels, and a keyed conversion postback. `server/services/adTrackingToken.ts` signs and verifies tokens. `ad_touchpoints` is written only by these routes.
- `shared/advertisingStats.ts` holds Wilson intervals, the two-proportion test, required sample size, five attribution models, fatigue detection, and forecasting. `server/services/advertisingExperimentService.ts` applies a measured winner.
- `activateCampaign` posts one planned creative/profile slot at a time, skips already-delivered slots, retries once, and wraps every destination link in a first-party click URL.

**Why:** The product owner requires the ads system to be completely first party and production grade, powered by MaxCore rather than ad spend.

**How to apply:** Do not add a paid-inventory, bid, budget, ROAS, or third-party tracking field. Keep measurement owner-scoped and idempotent. An unavailable engine must fail explicitly, never fall back to invented data.
