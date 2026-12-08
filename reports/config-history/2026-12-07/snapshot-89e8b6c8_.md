# Configuration deltas: `89e8b6c8^/imports/maxbooster7.5/` → HEAD

Files compared: **2933**; literals changed: **24**

Numeric reductions: **3**, numeric increases: **0**, non-numeric: **21**

## Numeric reductions

- `vitest.config.ts` `prop:statements`: 100 → 20
- `vitest.config.ts` `prop:functions`: 100 → 20
- `vitest.config.ts` `prop:lines`: 100 → 20

## Numeric increases

- none

## Non-numeric changes

- `client/src/components/distribution/ContentIDManager.tsx` `prop:title`: `Fingerprint Generated` → `Exact file digest saved`
- `client/src/components/distribution/ContentIDManager.tsx` `prop:label`: `Registered` → `Provider-confirmed registration`
- `client/src/components/distribution/ISRCManager.tsx` `prop:title`: `Codes Generated` → `Provisional codes generated`
- `client/src/components/studio/FlowStateCollaboration.tsx` `prop:title`: `Invitation sent` → `Room messages unavailable`
- `client/src/pages/SocialMedia.tsx` `prop:description`: `The AI service returned no usable content. Please try again.` → `Review the copy and suggested time, then choose Schedule to queue it.`
- `script/lib/serverBundles.ts` `prop:index`: `server/index.ts` → `src/index.ts`
- `server/db.ts` `prop:message`: `[DB] Failed to set statement_timeout on new connection` → `[DB] Failed to initialize application database session`
- `server/diffusion-gateway/index.ts` `prop:note`: `Relay server — GPU inference runs on MaxCore remote` → `Relay server — GPU inference runs on the supervised local MaxCore service`
- `server/routes/admin.ts` `prop:success`: `true` → `false`
- `server/routes/admin.ts` `prop:userRegistrationEnabled`: `true` → `false`
- `server/routes/autopilot.ts` `prop:message`: `Autopilot activated` → `Autopilot configuration saved for scheduled processing`
- `server/routes/distribution.ts` `prop:contentIdStatus`: `generating` → `fingerprint_generated`
- `server/routes/marketplace.ts` `prop:interactionType`: `purchase` → `like`
- `server/routes/maxcore.ts` `prop:action`: `start-7tb-download` → `content.generate`
- `server/routes/maxcoreProxy.ts` `prop:message`: `AI_SERVER_URL is not set on this environment` → `The local MaxCore subsystem is disabled or unavailable`
- `server/safety/envValidation.ts` `prop:required`: `true` → `false`
- `server/safety/envValidation.ts` `prop:description`: `PostgreSQL database connection string` → `PostgreSQL compatibility database URL`
- `server/services/autopilotLearningService.ts` `prop:source`: `maxcore` → `user_submitted`
- `server/services/autopilotLearningService.ts` `prop:trigger`: `high_engagement_post` → `measured_autopilot_outcome`
- `server/services/autopilotLearningService.ts` `prop:curriculum_hint`: `reinforce_high_engagement_visual_style` → `reinforce_high_engagement_style`
- `vite.config.ts` `prop:minify`: `esbuild` → `oxc`
