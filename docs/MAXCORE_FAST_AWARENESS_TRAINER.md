# MaxCore fast awareness trainer

## Why the loop was rebuilt

The first fast trainer trained a fresh random model on every cycle and
installed it unconditionally. Awareness supplied only a metadata label. A bad
cycle could replace a good model, and a static corpus produced endless churn.

The rebuilt path keeps the same operational-only boundary and the same
continuous lifecycle, but closes the loop:

```
observe -> curate -> train -> measure -> promote -> serve
```

Awareness now changes what the model trains on. A frozen holdout decides
whether the result may be served. The certified release path is unchanged.

## The loop

| Stage | What happens |
|---|---|
| Observe | `ai_model/training/awareness_curriculum.py` reads the current awareness snapshot through the same engine that backs `/api/awareness/unified/status`. It keeps per-domain numbers only: record count, source count, mean score, top score, metric names. Source text is never copied. |
| Curate | The fixed training budget is split across `music`, `social`, `advertising` and `culture` by a gentle domain weight (0.6–1.4). The weight uses fresh record count and source diversity, not scores from different sources. Records are selected, never duplicated. |
| Train | The compact native-torch transformer trains on the MaxCore-authored caption corpus, plus optional records exported by `parallel_script_engine`. The tokenizer trains on the curriculum only. |
| Measure | 15% of the authored corpus is frozen as an evaluation holdout. It is excluded from training and from tokenizer training. The candidate is scored in bits per character. |
| Promote | A candidate replaces the served champion only when it wins on the frozen holdout by at least `MAXCORE_FAST_MODEL_MIN_GAIN` (default 1%). If the authored corpus changes, the holdout fingerprint changes and the new run becomes the fresh baseline. |
| Serve | `FastModelAdapter` serves the promoted checkpoint through `LiveServingModel`. `model_loaded` and `trained_checkpoint_loaded` stay false. |

### Awareness never blocks a cycle

`read_profile()` tries the live snapshot first. If the scanner or storage is
down, it uses the last valid profile saved in
`MAXCORE_FAST_MODEL_DIR/awareness_profile.json`. If no profile exists, it uses
neutral weights. The trainer no longer waits 20 seconds for a snapshot.

### Bits per character, not token loss

Each run trains its own BPE vocabulary, so token-level loss is not comparable
between runs. Bits per character divides the total negative log-likelihood by
the number of holdout characters. It is vocabulary-independent.

### No churn

If the corpus and the awareness profile do not change, training is
deterministic and the candidate ties the champion. A tie is rejected. The
served model stays in place until a real improvement appears.

The champion pointer stores the holdout fingerprint. A changed corpus gives a
different fingerprint, so the old score is not compared. The next measured
run becomes the new baseline and the reason is recorded as
`evaluation_basis_changed`.

## What awareness still cannot do

- Scores are normalized within each source. The curriculum does not compare
  them across sources; it uses them only as profile evidence. The weight comes
  from coverage and source diversity.
- The holdout is MaxCore-authored caption text, not real posts. The gate
  measures language-model quality, not downstream engagement.
- Public source text still requires the rights manifest, a frozen public
  holdout and signed review. This path does not bypass that gate.

## State files

All files live under `MAXCORE_FAST_MODEL_DIR`.

| File | Purpose |
|---|---|
| `champion.json` | The promoted checkpoint, its holdout score, awareness snapshot id and promotion cycle. Written atomically. |
| `latest.json` | Boot pointer, kept in step with the champion. |
| `continuous.json` | Cycle count, sleep time, last error, promotions, rejections and the last 20 cycles. |
| `awareness_profile.json` | Last valid numerical awareness profile. |
| `runs/<run_id>/report.json` | Per-run report: curriculum counts, holdout metrics, validation loss, checkpoint digest. |
| `runs/<run_id>/corpus.json` | The exact curriculum the run trained on. |

A restart loads the champion immediately, serves it, and resumes the loop.

## Control surface

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/training/fast/start` | admin | Run a cycle now. If the continuous loop is sleeping, it wakes and uses the new body values for this and later cycles. Body: `steps`, `epochs`, `max_records`, `max_len`. |
| POST | `/api/training/fast/stop` | admin | Stop the continuous loop after the active cycle. A later start resumes it. The API stays up. |
| GET | `/api/training/fast/status` | admin | Training state, loop state, cycle history, champion, last candidate, promotions, rejections, profile source and release flags. |

`/api/training/live/status` and `/api/awareness/unified/status` also report
`operational_model` and `fast_trainer`.

## Continuous operation

The lifecycle matches the platform self-evolution engine: one owner, a
start/stop gate, an immediate first cycle, a fixed interval, an overlap guard,
durable state and health fields. It runs for as long as the MaxCore server
process runs. A failed cycle leaves the champion untouched and the loop
continues at the next interval.

```
MAXCORE_FAST_MODEL=1
MAXCORE_FAST_MODEL_CONTINUOUS=1
MAXCORE_FAST_MODEL_INTERVAL_SECONDS=3600
MAXCORE_FAST_MODEL_STEPS=300
MAXCORE_FAST_MODEL_EPOCHS=2
MAXCORE_FAST_MODEL_RECORDS=2000
MAXCORE_FAST_MODEL_CONTEXT=192
MAXCORE_FAST_MODEL_MIN_GAIN=0.01
```

- `MAXCORE_FAST_MODEL_CONTINUOUS` defaults to `1`. Set `0` for one boot run.
- `MAXCORE_FAST_MODEL_INTERVAL_SECONDS` defaults to 3600 and is clamped to
  60–86400.
- `MAXCORE_FAST_MODEL_MIN_GAIN` is clamped to 0–0.5. A larger value means fewer
  promotions and more stability.
- Scheduler state is stored in `continuous.json`. `/api/training/fast/status`
  reports `loop_running`, `continuous`, `interval_seconds`, `cycle`,
  `next_run_at`, `interval_healthy`, `last_error`, `champion`,
  `last_candidate`, `promotions` and `rejections`.

## Measured verification

Two real boots were run with `MAXCORE_FAST_MODEL_INTERVAL_SECONDS=60`,
`MAXCORE_FAST_MODEL_RECORDS=128` and `MAXCORE_FAST_MODEL_CONTEXT=64`.

Without PDIM, the scan fails and the trainer uses neutral weights. Cycle 1
promoted at `1.450438527` bits per character on 767 frozen holdout records
(215,551 characters). The curriculum was 44 advertising, 42 music and 42 social
records. Cycle 2 tied and was rejected. The fallback worked.

With the local PDIM owner (`server/lib/localPdimServer.ts`) on port 5556:

- `PING` returned `PONG` and MaxCore logged
  `[Storage] Connected to MaxBooster storage server`.
- `/api/awareness/unified/status` returned `ready=true`, a complete snapshot and
  6 sources. PDIM held `mb:awareness:v1:current`, the snapshot blob and every
  source observation record.
- Cycle 1 read a live profile: music had 60 records from 2 sources, social had
  19 from 1. Coverage weights were music `1.316667`, social `1.1125`, and the
  domains without fresh signal stayed at `1.0`.
- The curriculum shifted to 50 music, 41 social and 37 advertising records,
  against 42/42/44 with neutral weights.
- Cycle 1 promoted at `1.454780872` bits per character. Cycle 2 tied and was
  rejected.
- `/api/training/fast/status` reported `loop_running=true`,
  `interval_healthy=true`, `cycle=2`, `loaded=true`.
- `/api/training/live/status` reported `model_loaded=false`,
  `generation_model_loaded=true`,
  `generation_mode=operational_awareness_model`.
- Focused suite: 66 tests passed.

## Validation

```
env -u DATABASE_URL PYTHONPATH=. ../../../../python_runtime/bin/python3 -m unittest \
  tests.test_awareness_curriculum tests.test_fast_awareness_train \
  tests.test_server_training_startup tests.test_live_serving \
  tests.test_parallel_script_engine tests.test_parallel_script_endpoint \
  tests.test_db_schema_isolation
```

The new tests cover profile aggregation without source text, last-known-good
and neutral fallback, stable and disjoint holdout selection, weighted
curriculum budgets, the promotion gate, a rejected candidate, and a promoted
candidate.

## Remaining limits

- The model is small and CPU-only. Output quality is bounded by the corpus and
  the step budget.
- The holdout is authored caption text. A win means better prediction of that
  text, not proven marketing performance.
- Public source text still needs the rights manifest, a frozen public holdout
  and signed review.
- `model_loaded` stays false by design.
