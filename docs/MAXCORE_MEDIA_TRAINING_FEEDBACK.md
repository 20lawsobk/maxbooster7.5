# Media training feedback path

Measured image, audio, and video outcomes now use the same owner-scoped feedback
path as text:

```
autopilotLearningService
  -> pushTrainingFeedback
  -> POST /api/train/feedback
  -> mb:curriculum:<user_id>:feedback
```

The text or post signal stays the primary row. Each media asset is an extra row
with its own modality label. The generation routes read those rows through
`get_top_performers`, so image, audio, and video signals can guide later work.

## Payload

A media entry has a modality, a measured rate, and optional provenance:

```json
{
  "user_id": "admin-owner",
  "source": "media_performance",
  "trigger": "measured_media_outcome",
  "engagement_rate": 6.5,
  "platform": "instagram",
  "content_type": "advertising_campaign_post",
  "hook_type": "story",
  "media_type": "video",
  "modality": "video",
  "primary": false,
  "media": [
    {
      "modality": "image",
      "engagement_rate": 4.2,
      "asset_id": "img-1",
      "style_tags": ["cover", "neon"]
    },
    {
      "modality": "video",
      "engagement_rate": 8.0,
      "script_id": "vid-script-1",
      "style_tags": ["hook"]
    }
  ]
}
```

- `modality` is `text`, `image`, `audio`, or `video`. It defaults to `text`.
- `media` accepts up to three image, audio, or video entries.
- `primary: false` records only the media rows. It requires at least one entry.
- `asset_id` and `script_id` stay in the audit record. They are not used as
  style tags.

Each media row stores `content_type` as its modality and tags it with the
modality plus the supplied style tags:

```
image | cover | neon
audio | 808
video | hook
```

## MaxBooster side

`TrainingFeedbackPayload` has `modality`, `primary`, and `media`. The transport
validates every entry before the first HTTP call, so a bad row cannot leave a
partial save.

`autopilotLearningService.recordPerformance` sends `postData.media` with the
post signal. `recordMediaPerformance` sends one standalone image, audio, or video
outcome with `primary: false`.

Every measured outcome is recorded, including a low one. A low row stays in the
per-owner curriculum history and sorts below the top performers, so it does not
become a winning example. A supplied `engagement_rate` counts as measured even
when exposure counters are absent. A post with no counters and no supplied rate
is not a measured outcome and is not sent.

## Limits

- A media row needs an owner. Ownerless signals remain audit-only.
- A media entry needs a real number for `engagement_rate`. A null or missing
  rate is rejected before transport. A rate outside 0..10000 is also rejected.
- One request carries at most three media entries. The post path splits larger
  sets into batches of three, so no asset is dropped.
- Every measured outcome is stored. Low rows sort below top performers and do
  not become examples to copy.
- The per-owner curriculum keeps the newest 200 rows, shared with text.
- Only counts and labels cross the boundary. No media bytes, prompt text, or
  awareness source text are sent.
- This path stores training signals. It does not render or change media assets.

## Tests

```bash
# MaxCore endpoint
python -m pytest tests/test_autopilot_feedback_ingestion.py

# MaxBooster transport
npx vitest run server/services/__tests__/maxcoreSyncTrainingFeedback.test.ts
```
