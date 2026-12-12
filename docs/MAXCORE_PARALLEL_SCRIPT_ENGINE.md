# MaxCore parallel script engine

## Summary

`ai_model/generation/parallel_script_engine.py` turns one creative brief into
four linked scripts:

- **text** — hook, body, and CTA.
- **image** — prompt, headline, alt text, layout, palette, and aspect ratio.
- **audio** — concept, tempo, key, arrangement, instrumentation, and mix notes.
- **video** — scene-by-scene storyboard, timing, voiceover, and CTA frame.

Each media script also carries a `renderer_request`. The existing image, audio,
and video endpoints accept that request, so the engine plans and conditions the
work without copying the renderers.

The engine is built for the MaxCore trainer. It exports JSONL records and the
fast trainer can load them as supplemental records.

## Execution model

```
brief + awareness snapshot
          |
          v
   text spine (model)
          |
   +------+------+------+
   |      |      |      |
 image  audio  video  (parallel)
   |      |      |
   +------+------+
          |
    linked ScriptBundle
```

Text is the spine because the model call is the expensive stage. Image, audio,
and video then run at the same time from the same hook, body, and CTA. If the
text model fails, the engine uses a deterministic spine and marks the bundle
`partial`; the media scripts still complete.

## API

### `POST /api/generate/scripts/parallel`

Generation scope. The route uses the normal immutable generation plan and pins
a fresh awareness snapshot for the request. The app proxy exposes the same path.

```json
{
  "idea": "Midnight Drive",
  "platform": "tiktok",
  "goal": "streams",
  "tone": "cinematic",
  "genre": "phonk",
  "bpm": 140,
  "key": "F minor",
  "duration_seconds": 15,
  "modalities": ["text", "image", "audio", "video"],
  "max_workers": 4,
  "timeout_seconds": 25,
  "retries": 1
}
```

Response fields:

| Field | Meaning |
|---|---|
| `status` | `completed`, `partial`, or `failed`. |
| `scripts` | Per-modality status, source, content, latency, attempts, warnings. |
| `text`, `image`, `audio`, `video` | Convenience aliases for each content object. |
| `stage_ms` | Text time and parallel media time. |
| `plan_hash` | Immutable generation plan hash. |
| `snapshot_id` | Awareness snapshot used for the run. |
| `summary` | Requested, completed, and failed modalities. |
| `generation_plan` | Plan metadata added by the route decorator. |
| `validation` | Campaign validation result (`not_evaluated` is expected). |

### `GET /api/generate/scripts/parallel/status`

Returns engine health:

- text and visual model availability;
- started, completed, partial, failed, cached, and running counts;
- p50 and p95 latency;
- per-modality run and failure counts;
- cache entries and open circuits.

## Per-modality output

**Text** uses `ScriptAgent`. The output must contain a non-empty hook, body, and
CTA and must not leak generation controls.

**Image** uses `VisualSpecAgent` when a model is available. The prompt is
rejected if it contains stage or platform controls, is too short or too long,
repeats a trigram more than twice, or fails the readability probe. The engine
then uses a deterministic prompt, layout, palette, and aspect ratio.

**Audio** is an awareness-conditioned plan. It includes five sections, BPM,
key, instrumentation, vocal direction, SFX, mix notes, voiceover, and an audio
renderer request with `target_bpm`, `target_key`, and `duration`.

**Video** is an awareness-conditioned storyboard. It includes four or five
scenes, start and end times, shot size, camera, lighting, grade, on-screen text,
transitions, voiceover, music cue, CTA frame, and a `CinematicRequest`-shaped
renderer request.

## Reliability

- One worker per media modality, capped by `max_workers` (1–8).
- Per-modality deadline, bounded retries, and a 30-second circuit breaker after
  three failures.
- A failed modality does not cancel the other modalities.
- Complete bundles are cached for 60 seconds, bounded to 128 entries.
- The plan and awareness snapshot are created once per bundle and inherited by
  every worker through `contextvars`.
- Training records include the snapshot id, not the awareness text.

Thread timeouts are cooperative: the request returns at the deadline and queued
work is cancelled, but a running model call can finish in the background. The
engine does not claim that it can kill a Python thread.

## Trainer integration

Export records directly:

```python
from ai_model.generation.parallel_script_engine import (
    ParallelScriptEngine,
    ScriptBundleRequest,
    export_training_jsonl,
)

engine = ParallelScriptEngine(text_agent=script_agent, visual_agent=visual_agent)
bundles = engine.run_batch([request_a, request_b], max_parallel=2)
count = export_training_jsonl(bundles, "training/generated/parallel.jsonl")
```

Or use the CLI:

```bash
cd external/maxcore/artifacts/ai-training-server
PYTHONPATH=. python scripts/generate_parallel_training.py \
  --idea "Midnight Drive" --platform tiktok --genre phonk \
  --out training/generated/parallel.jsonl
```

`--media-only` produces image, audio, and video records without a text model.
`--briefs briefs.jsonl` reads one brief per line. Records contain `prompt`,
`completion`, `content_type`, `script`, `awareness_snapshot_id`, and plan
provenance.

The fast trainer reads the file when `MAXCORE_PARALLEL_TRAINING_PATH` points to
it:

```bash
MAXCORE_PARALLEL_TRAINING_PATH=training/generated/parallel.jsonl
```

`load_parallel_script_records()` keeps only valid records with 25–4000
characters, removes duplicates, and reports `supplemental_records` in the
training report.

## Measurements

| Check | Result |
|---|---|
| Three media workers, 300 ms each | 301.6 ms parallel, 900 ms serial estimate (2.98×). |
| Media-only CLI | 3 records in 133 ms, no text model. |
| Trainer supplemental load | 2 generated records accepted into a 128-record bounded run. |
| Engine and endpoint tests | 13 passed. |
| Decorated endpoint test | Campaign plan pinned, snapshot bound, 4 scripts completed. |
| Real fast-model HTTP check | All four scripts completed with a synthetic awareness snapshot. |

The real check used the existing 60-step operational fast model and the
decorated route with a synthetic awareness snapshot. The 192-token fast prompt
overflowed, so text used the live-awareness fallback. The visual model output
was rejected, so image used the deterministic prompt. The bundle reports both
sources and the warning. This is wiring evidence, not a quality claim.

A plain library call does not bind a request snapshot. In that mode a text
model failure can leave text failed while the three media scripts complete. The
HTTP route binds the snapshot through `_planned_generation`, so it is the
supported serving surface.

## Limits

- The engine produces scripts, not rendered media. Use the `renderer_request`
  with the existing image, audio, and video endpoints to render.
- Audio and video scripts are deterministic plans from the brief, awareness,
  technique profile, and text spine. They are not learned audio or video models.
- Text and image quality depend on the loaded model. The image gate replaces
  unreadable model prompts with deterministic ones.
- The cache is in memory and is lost on restart.
- The engine is operational tooling. It does not create a certified release.

## Files

- `ai_model/generation/parallel_script_engine.py` — engine, cache, breaker,
  metrics, export.
- `ai_model/training/fast_awareness_train.py` — supplemental record loader and
  trainer integration.
- `scripts/generate_parallel_training.py` — batch generation CLI.
- `server.py` — parallel script route and status route.
- `server/routes/maxcoreProxy.ts` — app proxy routes.
- `tests/test_parallel_script_engine.py` — 10 engine tests.
- `tests/test_parallel_script_endpoint.py` — 3 endpoint tests.
