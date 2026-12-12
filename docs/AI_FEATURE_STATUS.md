# AI feature status

This page records what the code serves now. It is not a model quality claim.

## Implemented in this change

| Area | Change | Where |
|---|---|---|
| Dead AI routes | Return HTTP 410 with `code: "AI_FEATURE_RETIRED"` instead of a generic 500 or a fake result. | `server/routes/ai.ts` |
| Feature inventory | `GET /api/ai/features` reports live, degraded, retired, and missing features. | `server/routes/ai.ts` |
| Hashtags | Uses `aiContentService.optimizeHashtags` through MaxCore social generation. | `server/routes/ai.ts` |
| Ad decisions | Calls `/api/platform/ads/optimize` with measured organic reach, engagement, clicks, and conversions. Spend, CPC, and ROAS fields are gone. | `server/services/unifiedAIController.ts` |
| Ad delivery | Campaign generation sends `connected_platforms` and activation posts through the user's connected social profiles. | `server/routes/advertising.ts`, `server/services/advertisingDispatchService.ts` |
| Paid-ad removal | Budget, spend, CPC, and ROAS inputs and outputs are removed from the ad routes, client, and MaxCore ad contracts. | `server/routes/advertising.ts`, `external/maxcore/artifacts/ai-training-server/server.py` |
| Help desk | Answers from the local knowledge base first. MaxCore is an optional wording pass, never the source of support facts. | `server/services/aiHelpDeskService.ts` |
| Feedback replay | Replays `mbs:training:feedback` after boot and every 5 minutes. Entries are removed only after owner curriculum acknowledgement. | `server/services/maxcoreSync.ts` |
| Media outcomes | Advertising dispatch and the autopilot engine attach measured image, audio, or video rows to `recordPerformance`. | `server/services/advertisingDispatchService.ts`, `server/autopilot-engine.ts` |
| Model state | MaxCore exposes `GET /api/models/{domain}/state` for social, advertising, content, and engagement. | `external/maxcore/artifacts/ai-training-server/server.py` |
| Log wording | The “GPT-5.2 level” claim is replaced with “deterministic social content engine.” | `server/services/advancedSocialAIService.ts` |

## Live

- Captions, hooks, CTAs, ad copy, and video scripts through MaxCore.
- Organic ad promotion through MaxCore, delivered on the user's connected social profiles.
- Video rendering through MaxCore job routes.
- Mixing and mastering decisions from measured PCM features.
- Account analytics prediction and observed summaries.
- Social and advertising autopilot.
- Training and feedback ingestion.

## First-party advertising system

Advertising is a first-party organic promotion engine. It does not use a
third-party ad server, pixel vendor, ad network SDK, or data broker.

- **Delivery planning** comes from MaxCore `/platform/ads/plan`: UCB1 ranking
  with a Wilson lower bound, cold-start exploration, a per-profile daily post
  cap, and minimum spacing between posts.
- **Measurement** comes from MaxCore `/platform/ads/measure`: the next action is
  `AMPLIFY`, `MAINTAIN`, `REFRESH`, or `TEST`, with measured fatigue and a
  95%-interval forecast.
- **Tracking** is served by this app at `/api/ad-tracking/click/:token`,
  `/pixel/:token.gif`, and `/conversion`. Every token is HMAC-signed and every
  write is idempotent.
- **Attribution** supports first-click, last-click, linear, time-decay, and
  position-based models over stored `ad_touchpoints` rows.
- **Experiments** use a two-proportion test and Wilson intervals. Applying a
  winner reorders the campaign and pauses the losing creatives.
- **No spend surface**: there is no budget, bid, CPC, ROAS, or auction field in
  the ad contracts, storage writes, or UI.

## Degraded

- **Image generation**: the route is live, but the renderer is a PIL gradient and typography compositor. It is not a diffusion image model.
- **Audio generation**: dataset retrieval, synthesis, arrangement, and DSP. It is not a learned music model.
- **Stem separation**: FFT frequency filtering. It is not ML source separation.
- **Assistant**: local knowledge base. The chat path does not call a language model.
- **Ad optimization**: scores measured organic reach and engagement. Budget allocation, paid bidding, and ROI forecasting are not part of the product.

## Compute

Max Booster runs MaxCore on its own digital GPU stack: a SIMT execution backend
with the CUDA thread, block, warp, shared-memory, and kernel model rebuilt in
software. The `.cu` kernels are written from scratch and translated to `.py`,
so the ad, social, audio, image, and video paths do not need CUDA hardware. The
digital GPU is present and used; model checkpoints are a separate asset question.

## Missing until an external asset is installed

- A local diffusion image checkpoint.
- A licensed generative audio checkpoint.
- Demucs or an equivalent source-separation model.
- A trained engagement ranker and a frozen evaluation set built from real posts.
- Retrieval and tool contracts for the assistant.

These need model files, licensed data, or product decisions. They are not hidden behind fake local output. They are not GPU blockers: the digital GPU stack already executes model math.

## Checks

```
npm run check:server
npx vitest run server/services/__tests__/aiHelpDeskService.test.ts \
  server/services/__tests__/maxcoreSyncTrainingFeedback.test.ts \
  server/services/__tests__/advertisingDispatchLearning.test.ts \
  server/__tests__/autopilotEngineMediaLearning.test.ts
cd external/maxcore/artifacts/ai-training-server && \
  env -u DATABASE_URL PYTHONPATH=. ../../../../python_runtime/bin/python3 -m pytest \
  tests/test_model_state_provenance.py tests/test_autopilot_feedback_ingestion.py -q
```
