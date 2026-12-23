from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

from ai_model.generation.modalities import OUTPUT_MODALITIES
from ai_model.generation.parallel_script_engine import (
    ParallelScriptEngine,
    ScriptBundleRequest,
    ScriptEngineError,
    export_training_jsonl,
)
from ai_model.training.fast_awareness_train import load_parallel_script_records


def text_response(req):
    return SimpleNamespace(
        hook="This drop is different.",
        body="Built for the late-night crowd that keeps the city awake.",
        cta="Stream it now.",
        source="fake-model",
    )


def visual_response(req):
    return SimpleNamespace(
        thumbnail_prompt="Neon-lit artist portrait with motion blur",
        layout="vertical_9_16",
        color_scheme="dark_neon",
    )


class ParallelScriptEngineTests(unittest.TestCase):
    def engine(self, **kwargs):
        return ParallelScriptEngine(
            text_runner=kwargs.pop("text_runner", text_response),
            visual_runner=kwargs.pop("visual_runner", visual_response),
            cache_ttl_seconds=kwargs.pop("cache_ttl_seconds", 0),
            **kwargs,
        )

    def request(self, **kwargs):
        defaults = dict(
            idea="Midnight Drive",
            platform="tiktok",
            goal="streams",
            tone="cinematic",
            genre="phonk",
            target_audience="late-night listeners",
            awareness="[HIGH] late-night listening",
            duration_seconds=15.0,
        )
        defaults.update(kwargs)
        return ScriptBundleRequest(**defaults)

    def test_bundle_generates_all_four_script_types(self):
        bundle = self.engine().run(self.request())

        self.assertEqual(bundle.status, "completed")
        self.assertEqual(set(bundle.scripts), set(OUTPUT_MODALITIES))
        for script in bundle.scripts.values():
            self.assertEqual(script.status, "completed", script.error)

        self.assertEqual(bundle.scripts["text"].content["hook"], "This drop is different.")
        self.assertIn("renderer_request", bundle.scripts["image"].content)
        self.assertEqual(len(bundle.scripts["audio"].content["structure"]), 5)
        self.assertGreaterEqual(len(bundle.scripts["video"].content["scenes"]), 4)
        self.assertEqual(
            bundle.scripts["video"].content["cta_frame"]["text"],
            "Stream it now.",
        )
        self.assertTrue(bundle.plan_hash)
        self.assertEqual(bundle.to_dict()["summary"]["failed"], [])

    def test_media_stage_runs_in_parallel(self):
        engine = self.engine()
        # Warm imports and deterministic builders before timing.
        engine.run(self.request(modalities=("image", "audio", "video")))

        original_audio = engine._audio_script
        original_video = engine._video_script

        def slow_audio(req, spine):
            time.sleep(0.25)
            return original_audio(req, spine)

        def slow_video(req, spine):
            time.sleep(0.25)
            return original_video(req, spine)

        engine._audio_script = slow_audio
        engine._video_script = slow_video

        started = time.monotonic()
        bundle = engine.run(self.request())
        elapsed = time.monotonic() - started

        self.assertEqual(bundle.status, "completed")
        self.assertGreaterEqual(bundle.stage_ms["media_parallel"], 200)
        self.assertLess(bundle.stage_ms["media_parallel"], 600)
        self.assertLess(elapsed, 0.85)

    def test_text_failure_does_not_block_media(self):
        def failing_text(req):
            raise RuntimeError("model unavailable")

        bundle = self.engine(
            text_runner=failing_text, cache_ttl_seconds=0
        ).run(self.request(modalities=("text", "image", "video"), retries=0))

        self.assertEqual(bundle.status, "partial")
        self.assertEqual(bundle.scripts["text"].status, "failed")
        self.assertEqual(bundle.scripts["image"].status, "completed")
        self.assertEqual(bundle.scripts["video"].status, "completed")
        self.assertEqual(
            bundle.scripts["video"].content["cta_frame"]["text"],
            "Stream Midnight Drive now.",
        )

    def test_retry_then_success(self):
        calls = {"count": 0}

        def flaky_text(req):
            calls["count"] += 1
            if calls["count"] == 1:
                raise RuntimeError("transient")
            return text_response(req)

        bundle = self.engine(text_runner=flaky_text).run(
            self.request(modalities=("text",), retries=1)
        )
        self.assertEqual(bundle.status, "completed")
        self.assertEqual(bundle.scripts["text"].attempts, 2)

    def test_cache_reuses_complete_bundle(self):
        calls = {"count": 0}

        def counted_text(req):
            calls["count"] += 1
            return text_response(req)

        engine = self.engine(text_runner=counted_text, cache_ttl_seconds=60)
        first = engine.run(self.request())
        second = engine.run(self.request())

        self.assertFalse(first.cached)
        self.assertTrue(second.cached)
        self.assertEqual(calls["count"], 1)
        self.assertEqual(engine.status()["requests"]["cached"], 1)

    def test_export_contains_all_types_and_no_raw_awareness(self):
        bundle = self.engine().run(self.request())
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "parallel.jsonl"
            count = export_training_jsonl([bundle], output)
            raw = output.read_text(encoding="utf-8")
            records = [json.loads(line) for line in raw.splitlines()]

        self.assertEqual(count, 4)
        self.assertEqual({row["content_type"] for row in records}, set(OUTPUT_MODALITIES))
        self.assertNotIn("late-night listening", raw)
        self.assertNotIn("awareness", json.dumps(records[0]).replace("awareness_snapshot_id", ""))

    def test_trainer_loader_reads_exported_records(self):
        bundle = self.engine().run(self.request())
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "parallel.jsonl"
            export_training_jsonl([bundle], output)
            records = load_parallel_script_records(output)
        self.assertEqual(len(records), 4)
        self.assertEqual(
            {row["content_type"] for row in records},
            set(OUTPUT_MODALITIES),
        )
        self.assertTrue(all(row["text"].startswith("<PLATFORM_TIKTOK>") for row in records))

    def test_invalid_modality_is_rejected(self):
        with self.assertRaises(ScriptEngineError):
            self.engine().run(self.request(modalities=("text", "podcast")))

    def test_media_generation_without_text_model(self):
        bundle = self.engine(text_runner=None).run(
            self.request(modalities=("image", "audio", "video"))
        )
        self.assertEqual(bundle.status, "completed")
        self.assertNotIn("text", bundle.scripts)
        self.assertEqual(len(bundle.training_records()), 3)

    def test_batch_returns_one_bundle_per_request(self):
        engine = self.engine(cache_ttl_seconds=0)
        results = engine.run_batch(
            [self.request(idea="One"), self.request(idea="Two")], max_parallel=2
        )
        self.assertEqual(len(results), 2)
        self.assertTrue(all(isinstance(item, object) for item in results))
        self.assertTrue(all(getattr(item, "status", "") == "completed" for item in results))


if __name__ == "__main__":
    unittest.main()
