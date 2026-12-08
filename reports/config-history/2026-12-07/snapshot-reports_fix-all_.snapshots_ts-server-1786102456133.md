# Configuration deltas: `reports/fix-all/.snapshots/ts-server-1786102456133` → HEAD

Files compared: **325**; literals changed: **100**

Numeric reductions: **2**, numeric increases: **3**, non-numeric: **95**

## Numeric reductions

- `server/routes/files.ts` `prop:maxFiles`: 10 → 1
- `server/services/algorithmIntelligence.ts` `prop:hashtagReach`: 50 → 48

## Numeric increases

- `server/services/aiContentService.ts` `prop:confidence`: 0.92 → 1
- `server/services/algorithmIntelligence.ts` `prop:impressionRatio`: 1 → 62
- `server/services/algorithmIntelligence.ts` `prop:followerGrowth`: 0 → 0.6

## Non-numeric changes

- `server/automation-system.ts` `prop:success`: `true` → `false`
- `server/automation-system.ts` `prop:message`: `Posted to social media` → `post-social-media failed: schedulePost returned no record`
- `server/index.ts` `prop:status`: `404` → `degraded`
- `server/middleware/auth.ts` `prop:error`: `Two-factor authentication required for this action` → `Paid subscription required`
- `server/middleware/selfHealingMiddleware.ts` `prop:error`: `Access denied` → `Service unavailable`
- `server/middleware/selfHealingMiddleware.ts` `prop:code`: `IP_BLOCKED` → `SECURITY_STATE_UNAVAILABLE`
- `server/middleware/selfHealingMiddleware.ts` `prop:message`: `Your IP has been temporarily blocked due to suspicious activity` → `Security policy state is temporarily unavailable`
- `server/routes/admin/index.ts` `prop:error`: `No valid fields to update` → `User reporting is unavailable until a durable report workflow is configured`
- `server/routes/admin.ts` `prop:pending`: `0` → `flagged`
- `server/routes/admin.ts` `prop:reviewed`: `0` → `dismissed`
- `server/routes/admin.ts` `prop:resolved`: `0` → `removed`
- `server/routes/admin.ts` `prop:success`: `true` → `false`
- `server/routes/admin.ts` `prop:status`: `reviewed` → `response_received`
- `server/routes/admin.ts` `prop:userRegistrationEnabled`: `true` → `false`
- `server/routes/admin.ts` `prop:reason`: `@sentry/node unavailable — check installation and restart the server` → `flagged_content`
- `server/routes/advertising.ts` `prop:status`: `active` → `draft`
- `server/routes/advertising.ts` `prop:message`: `Advertising autopilot activated` → `Advertising autopilot started`
- `server/routes/advertising.ts` `prop:methodology`: `organic_amplification` → `unavailable`
- `server/routes/auth.ts` `prop:message`: `No active session found` → `No active session to extend`
- `server/routes/auth.ts` `prop:action`: `reauth_required` → `reauthorize`
- `server/routes/auth.ts` `prop:outcome`: `token_refresh_successful` → `session_extended`
- `server/routes/autopilot.ts` `prop:message`: `Autopilot activated` → `Autopilot configuration saved for scheduled processing`
- `server/routes/contracts.ts` `prop:message`: `Contract sent for signature` → `Dispute created. Our team will review within 24-48 hours.`
- `server/routes/contracts.ts` `prop:status`: `pending_signature` → `open`
- `server/routes/distribution.ts` `prop:error`: `Failed to create campaign - database insert returned null` → `Release can no longer be edited`
- `server/routes/distribution.ts` `prop:status`: `draft` → `pending`
- `server/routes/distribution.ts` `prop:message`: `Release has not been submitted yet. Submit it first before checking status.` → `This release cannot be deleted because its DSP takedown has not been submitted.`
- `server/routes/distribution.ts` `prop:source`: `labelgrid` → `toolost_api`
- `server/routes/distribution.ts` `prop:contentIdStatus`: `generating` → `fingerprint_generated`
- `server/routes/distribution.ts` `prop:type`: `draft_saved` → `stream_discrepancy_dispute`
- `server/routes/dmca.ts` `prop:message`: `DMCA notice submitted successfully. It will be reviewed within 24-48 hours.` → `Strike revoked successfully`
- `server/routes/fanCampaigns.ts` `prop:status`: `sent` → `needs_reconciliation`
- `server/routes/marketplace.ts` `prop:interactionType`: `purchase` → `like`
- `server/routes/socialMedia.ts` `prop:status`: `read` → `draft`
- `server/routes/socialMedia.ts` `prop:error`: `Reply content is required` → `Post delivery started while the delete was being processed.`
- `server/routes/socialMedia.ts` `prop:message`: `Please enter a reply message.` → `At least one platform is required`
- `server/routes/socialMedia.ts` `prop:name`: `New Release Friday` → `Thank you`
- `server/routes/socialMedia.ts` `prop:content_category`: `general` → `pricing`
- `server/routes/studio.ts` `prop:status`: `completed` → `pending`
- `server/routes/studio.ts` `prop:error`: `Some track IDs are invalid or do not belong to this project` → `DAW state save could not be verified`
- `server/routes/studioWarping.ts` `prop:message`: `Warp rendering started. The clip will be updated when complete.` → `All warp markers deleted`
- `server/routes/vstBridge.ts` `prop:nativeProcessing`: `true` → `false`
- `server/routes/webhooks/stripe.ts` `prop:status`: `completed` → `active`
- `server/routes/webhooks/stripe.ts` `prop:success`: `true` → `false`
- `server/routes/webhooks/stripe.ts` `prop:message`: `Payment intent succeeded (no user context)` → `Merchant settlement is reconciled from its Checkout Session`
- `server/routes.ts` `prop:dataExportStatus`: `pending` → `ready`
- `server/routes.ts` `prop:acknowledged`: `false` → `true`
- `server/routes.ts` `prop:id`: `upload-track` → `stripe`
- `server/routes.ts` `prop:apiVersion`: `2025-12-15.clover` → `2026-02-25.clover`
- `server/services/advancedSocialAIService.ts` `prop:id`: `twitter` → `x`
- `server/services/advancedSocialAIService.ts` `prop:type`: `concise` → `improvement`
- `server/services/advertisingAIService.ts` `prop:messagingTone`: `Casual` → ``
- `server/services/advertisingAIService.ts` `prop:callToAction`: `Stream Now` → ``
- `server/services/aiContentService.ts` `prop:tone`: `professional` → `authentic`
- `server/services/aiContentService.ts` `prop:reasoning`: `Friday evening is peak engagement time for music content — weekend kickoff` → `MaxCore social autopilot posting window`
- `server/services/aiInsightsEngine.ts` `prop:title`: `Strong Revenue Growth` → `Increase Platform Distribution`
- `server/services/aiInsightsEngine.ts` `prop:category`: `revenue` → `distribution`
- `server/services/aiInsightsEngine.ts` `prop:expectedImpact`: `+15-20% additional growth` → `-25% churn risk`
- `server/services/aiInsightsEngine.ts` `prop:description`: `Post daily content on TikTok and Instagram featuring your music.` → `Provide guided tutorial for underutilized features with high value.`
- `server/services/artistProfileService.ts` `prop:status`: `queued` → `error`
- `server/services/auditLoggerService.ts` `prop:archived`: `false` → `0`
- `server/services/distributionService.ts` `prop:success`: `true` → `false`
- `server/services/distributionService.ts` `prop:status`: `processing` → `active`
- `server/services/dmcaService.ts` `prop:contentType`: `project` → `notice`
- `server/services/instantPayoutService.ts` `prop:success`: `false` → `true`
- `server/services/instantPayoutService.ts` `prop:title`: `Payout Pending - Action Required` → `Money Received!`
- `server/services/instantPayoutService.ts` `prop:action`: `connect_bank_account` → `stripe_transfer_untracked_reconciled`
- `server/services/instantPayoutService.ts` `prop:operation`: `increment_total_payouts` → `transfer_failed_balance_restored`
- `server/services/labelgrid-service.ts` `prop:status`: `draft` → `live`
- `server/services/multimodalGenerationService.ts` `prop:redirect`: `follow` → `manual`
- `server/services/multimodalGenerationService.ts` `prop:source`: `local_ffmpeg` → `maxcore_audio_conductor`
- `server/services/musicWorkflowAutomationService.ts` `prop:name`: `Auto-Analyze Uploaded Tracks` → `Track Upload Follow-up`
- `server/services/musicWorkflowAutomationService.ts` `prop:default`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:suggestGenre`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:postToSocial`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:sendConfirmationEmail`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:setFollowUpReminder`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:triggerABTest`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:tryNewPostingTime`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:checkPROBalance`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:generateReport`: `true` → `false`
- `server/services/musicWorkflowAutomationService.ts` `prop:title`: `Track Analysis Complete` → `Track Upload Processed`
- `server/services/musicWorkflowAutomationService.ts` `prop:link`: `/collaborations` → `/projects`
- `server/services/musicWorkflowAutomationService.ts` `prop:source`: `Self` → `Press Release`
- `server/services/notificationService.ts` `prop:marketing`: `true` → `📢`
- `server/services/notificationService.ts` `prop:system`: `true` → `⚙️`
- `server/services/pdimMediaStorageService.ts` `prop:folder`: `voices` → `videos`
- `server/services/pdimMediaStorageService.ts` `prop:type`: `voice_synthesis` → `music_video`
- `server/services/releaseWorkflowService.ts` `prop:error`: `Release not found` → `Release not found or access denied`
- `server/services/socialStrategyAIService.ts` `prop:tone`: `energetic` → ``
- `server/services/socialStrategyAIService.ts` `prop:type`: `post` → `recommendation`
- `server/services/stripeService.ts` `prop:status`: `completed` → `generated`
- `server/services/unifiedAIController.ts` `prop:status`: `healthy` → `unhealthy`
- `server/services/unifiedAIController.ts` `prop:initialized`: `true` → `false`
- `server/storage.ts` `prop:title`: `Top performing content identified` → `Negative mention detected`
