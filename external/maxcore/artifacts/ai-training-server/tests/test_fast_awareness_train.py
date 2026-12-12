import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ai_model.generation.live_serving import LiveModelUnavailable, LiveServingModel
from ai_model.training.fast_awareness_train import (
    FastModelAdapter,
    FastTrainService,
    load_latest_adapter,
    train_fast,
)


class FastAwarenessTrainingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        os.environ["MAXCORE_FAST_MODEL_DIR"] = str(Path(self.temp.name) / "state")

    def tearDown(self):
        os.environ.pop("MAXCORE_FAST_MODEL_DIR", None)

    def test_bounded_run_writes_loadable_checkpoint_and_report(self):
        run = Path(self.temp.name) / "state" / "runs" / "run"
        report = train_fast(
            steps=20,
            epochs=1,
            max_records=128,
            max_len=64,
            dim=32,
            layers=1,
            heads=2,
            vocab_size=256,
            batch_size=4,
            output_dir=run,
        )
        checkpoint = Path(report["checkpoint_path"])
        self.assertTrue(checkpoint.is_file())
        self.assertTrue((run / "report.json").is_file())
        self.assertEqual(report["backend_scope"], "cpu-torch-operational")
        self.assertTrue(0 <= report["validation_loss"] < 20)
        self.assertFalse(report["trained_checkpoint_loaded"])
        adapter = FastModelAdapter(checkpoint)
        self.assertTrue(adapter.operational_only)
        self.assertEqual(adapter.max_len, 64)
        self.assertIn("checkpoint_sha256", adapter.status())
        latest, latest_report = load_latest_adapter()
        self.assertIsNotNone(latest)
        self.assertEqual(latest_report["run_id"], report["run_id"])

    def test_operational_adapter_requires_probable_serving_context(self):
        run = Path(self.temp.name) / "overflow"
        report = train_fast(
            steps=20,
            epochs=1,
            max_records=128,
            max_len=64,
            dim=32,
            layers=1,
            heads=2,
            vocab_size=256,
            batch_size=4,
            output_dir=run,
        )
        adapter = FastModelAdapter(Path(report["checkpoint_path"]))
        long_prompt = "<PLATFORM_TIKTOK> " + "word " * 200 + "<STAGE_HOOK>"
        with self.assertRaises(LiveModelUnavailable):
            adapter.generate(long_prompt, 20)

    def test_operational_model_never_becomes_a_certified_release(self):
        serving = LiveServingModel()
        adapter = Mock(
            runtime_only=False,
            operational_only=True,
            checkpoint_sha256="a" * 64,
            tokenizer=Mock(),
        )
        serving.install_operational(adapter, {"checkpoint_sha256": "a" * 64})
        self.assertTrue(serving.available)
        self.assertTrue(serving.operational_available)
        self.assertFalse(serving.certified_available)
        self.assertTrue(serving.status()["operational_model"])
        self.assertFalse(serving.status()["trained_checkpoint_loaded"])
        # A failed release check clears only a certified adapter.
        serving.clear_certified()
        self.assertTrue(serving.available)
        serving.clear_operational()
        self.assertFalse(serving.available)

    def test_service_reports_a_failed_run_without_claiming_a_model(self):
        service = FastTrainService(engine_factory=Mock())
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            side_effect=RuntimeError("scan offline"),
        ):
            service.start(steps=20, max_records=128, max_len=64)
            service._thread.join(30)
        status = service.status()
        self.assertEqual(status["training"], "failed")
        self.assertFalse(status["loaded"])
        self.assertFalse(status["running"])
        self.assertEqual(status["cycle"], 1)
        restored = FastTrainService(engine_factory=Mock())
        self.assertEqual(restored.status()["cycle"], 1)
        self.assertIn("scan offline", restored.status()["last_error"])

    def test_continuous_service_trains_then_sleeps_and_stops(self):
        checkpoint = Path(self.temp.name) / "fake-checkpoint.pt"
        checkpoint.write_bytes(b"operational")
        report = {
            "run_id": "run-continuous-1",
            "checkpoint_path": str(checkpoint),
            "validation_loss": 1.25,
            "perplexity": 3.49,
            "elapsed_seconds": 0.1,
        }
        engine = Mock()
        engine.current_snapshot.return_value = object()
        adapter = Mock()
        adapter.status.return_value = {"checkpoint_sha256": "b" * 64}
        on_ready = Mock()
        service = FastTrainService(
            engine_factory=Mock(return_value=engine),
            on_ready=on_ready,
            continuous=True,
            interval_seconds=60,
        )
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=report,
        ), patch(
            "ai_model.training.fast_awareness_train.FastModelAdapter",
            return_value=adapter,
        ):
            service.start(steps=20)
            deadline = time.time() + 5
            while time.time() < deadline:
                status = service.status()
                if status["cycle"] >= 1 and status["training"] == "sleeping":
                    break
                time.sleep(0.02)
            status = service.status()
            self.assertEqual(status["cycle"], 1)
            self.assertEqual(status["training"], "sleeping")
            self.assertTrue(status["loaded"])
            self.assertTrue(status["loop_running"])
            self.assertTrue(status["interval_healthy"])
            self.assertIsNotNone(status["next_run_at"])
            self.assertEqual(status["run_id"], "run-continuous-1")
            on_ready.assert_called_once()

            service.stop()
            service._thread.join(5)
        status = service.status()
        self.assertFalse(status["loop_running"])
        self.assertFalse(status["running"])
        self.assertFalse(status["interval_healthy"])
        self.assertEqual(status["training"], "stopped")
        persisted = json.loads(
            (Path(self.temp.name) / "state" / "continuous.json").read_text()
        )
        self.assertEqual(persisted["training"], "stopped")
        self.assertEqual(persisted["cycle"], 1)
        self.assertEqual(len(persisted["history"]), 1)

        # A later start resumes the same continuous mode.
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=report,
        ), patch(
            "ai_model.training.fast_awareness_train.FastModelAdapter",
            return_value=adapter,
        ):
            service.start(steps=20)
            deadline = time.time() + 5
            while time.time() < deadline:
                status = service.status()
                if status["cycle"] >= 2 and status["training"] == "sleeping":
                    break
                time.sleep(0.02)
            status = service.status()
            self.assertEqual(status["cycle"], 2)
            self.assertTrue(status["loop_running"])
            service.stop()
            service._thread.join(5)

    def test_continuous_loop_survives_a_failed_cycle(self):
        engine = Mock()
        engine.current_snapshot.return_value = object()
        service = FastTrainService(
            engine_factory=Mock(return_value=engine),
            continuous=True,
            interval_seconds=60,
        )
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            side_effect=RuntimeError("temporary failure"),
        ):
            service.start(steps=20)
            deadline = time.time() + 5
            while time.time() < deadline:
                status = service.status()
                if status["cycle"] >= 1 and status["training"] == "sleeping":
                    break
                time.sleep(0.02)
            status = service.status()
            self.assertEqual(status["cycle"], 1)
            self.assertEqual(status["training"], "sleeping")
            self.assertTrue(status["loop_running"])
            self.assertTrue(status["interval_healthy"])
            self.assertIn("temporary failure", status["last_error"])
            self.assertFalse(status["loaded"])
            service.stop()
            service._thread.join(5)

    def test_start_wakes_a_sleeping_continuous_loop(self):
        checkpoint = Path(self.temp.name) / "wake-checkpoint.pt"
        checkpoint.write_bytes(b"operational")
        report = {
            "run_id": "run-wake",
            "checkpoint_path": str(checkpoint),
            "validation_loss": 1.3,
            "perplexity": 3.67,
            "elapsed_seconds": 0.1,
        }
        engine = Mock()
        engine.current_snapshot.return_value = object()
        adapter = Mock()
        adapter.status.return_value = {"checkpoint_sha256": "c" * 64}
        service = FastTrainService(
            engine_factory=Mock(return_value=engine),
            on_ready=Mock(),
            continuous=True,
            interval_seconds=60,
        )
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=report,
        ), patch(
            "ai_model.training.fast_awareness_train.FastModelAdapter",
            return_value=adapter,
        ):
            service.start(steps=20)
            deadline = time.time() + 5
            while time.time() < deadline:
                if service.status()["training"] == "sleeping":
                    break
                time.sleep(0.02)
            self.assertEqual(service.status()["cycle"], 1)

            wake = service.start(steps=20)
            self.assertTrue(wake["started"])
            self.assertTrue(wake["woke"])
            deadline = time.time() + 5
            while time.time() < deadline:
                status = service.status()
                if status["cycle"] >= 2 and status["training"] == "sleeping":
                    break
                time.sleep(0.02)
            self.assertEqual(service.status()["cycle"], 2)
            self.assertTrue(service.status()["loop_running"])
            service.stop()
            service._thread.join(5)

    def test_start_while_a_cycle_runs_is_rejected_without_deadlock(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_train(**_kwargs):
            entered.set()
            release.wait(5)
            raise RuntimeError("stop the test")

        service = FastTrainService(engine_factory=Mock())
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            side_effect=slow_train,
        ):
            first = service.start(steps=20)
            self.assertTrue(first["started"])
            self.assertTrue(entered.wait(5))
            second = service.start(steps=20)
            self.assertFalse(second["started"])
            release.set()
            service._thread.join(5)


if __name__ == "__main__":
    unittest.main()
