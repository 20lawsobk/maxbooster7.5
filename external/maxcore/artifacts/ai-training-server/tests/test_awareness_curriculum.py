import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ai_model.training import awareness_curriculum as curriculum
from ai_model.training.fast_awareness_train import (
    FastModelAdapter,
    FastTrainService,
    load_items,
    publish_champion,
    train_fast,
)

TINY = dict(
    steps=20,
    epochs=1,
    max_records=128,
    max_len=64,
    dim=32,
    layers=1,
    heads=2,
    vocab_size=256,
    batch_size=4,
)


class FakeSnapshot:
    def __init__(self, document):
        self.id = document["id"]
        self._document = document

    def to_dict(self):
        return json.loads(json.dumps(self._document))


def snapshot_document():
    return {
        "id": "snapshot-a",
        "created_at": 1000.0,
        "domains": {
            "music": [
                {
                    "score": 0.9,
                    "metric": "saves",
                    "source": "bluesky_peak_music",
                    "observed_at": 999.0,
                    "text": "SECRET SOURCE TEXT MUST NOT BE COPIED",
                }
            ],
            "social": [
                {
                    "score": 0.4,
                    "metric": "likes",
                    "source": "mastodon_peak_social",
                    "observed_at": 999.0,
                    "text": "ANOTHER SECRET",
                }
            ],
            "advertising": [],
            "culture": [],
        },
    }


class AwarenessProfileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        os.environ["MAXCORE_FAST_MODEL_DIR"] = str(Path(self.temp.name) / "state")
        self.path = Path(self.temp.name) / "awareness_profile.json"
        patcher = patch.object(curriculum, "profile_path", return_value=self.path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        os.environ.pop("MAXCORE_FAST_MODEL_DIR", None)

    def test_profile_keeps_numbers_and_drops_source_text(self):
        engine = Mock()
        engine.current_snapshot.return_value = FakeSnapshot(snapshot_document())
        profile = curriculum.read_profile(engine, now=1001.0)
        self.assertEqual(profile["source"], "live")
        self.assertEqual(profile["snapshot_id"], "snapshot-a")
        self.assertEqual(profile["totals"], {"records": 2, "sources": 2})
        self.assertAlmostEqual(profile["domains"]["music"]["mean_score"], 0.9)
        self.assertAlmostEqual(profile["domains"]["social"]["mean_score"], 0.4)
        self.assertNotIn("SECRET", json.dumps(profile))
        self.assertTrue(self.path.is_file())

    def test_profile_uses_last_known_good_when_the_engine_fails(self):
        engine = Mock()
        engine.current_snapshot.return_value = FakeSnapshot(snapshot_document())
        curriculum.read_profile(engine, now=1001.0)

        failing = Mock()
        failing.current_snapshot.side_effect = RuntimeError("storage offline")
        cached = curriculum.read_profile(failing, now=1002.0)
        self.assertEqual(cached["source"], "cached")
        self.assertEqual(cached["snapshot_id"], "snapshot-a")
        self.assertFalse(cached["stale"])

        stale = curriculum.read_profile(failing, now=1001.0 + 7200)
        self.assertTrue(stale["stale"])

    def test_profile_falls_back_to_neutral_without_a_cache(self):
        failing = Mock()
        failing.current_snapshot.side_effect = RuntimeError("storage offline")
        profile = curriculum.read_profile(failing, now=1001.0)
        self.assertEqual(profile["source"], "neutral")
        self.assertEqual(profile["totals"]["records"], 0)
        self.assertEqual(
            curriculum.domain_weights(profile),
            {domain: 1.0 for domain in curriculum.DOMAINS},
        )


class CurriculumTests(unittest.TestCase):
    def _items(self):
        items = []
        for index in range(80):
            items.append({"genre": "pop", "text": f"music record {index} with a full caption"})
        for index in range(80):
            items.append({"platform": "TikTok", "text": f"social record {index} with a full caption"})
        for index in range(40):
            items.append({"product": "Tape", "text": f"ad record {index} with a full caption"})
        return items

    def test_holdout_is_stable_and_disjoint(self):
        items = self._items()
        train_a, holdout_a = curriculum.split_holdout(items, ratio=0.15)
        train_b, holdout_b = curriculum.split_holdout(items, ratio=0.15)
        self.assertEqual([row["text"] for row in holdout_a], [row["text"] for row in holdout_b])
        self.assertEqual(len(train_a) + len(holdout_a), len(items))
        self.assertFalse({row["text"] for row in train_a} & {row["text"] for row in holdout_a})

    def test_budget_follows_awareness_weights(self):
        weights = {"music": 1.4, "social": 0.6, "advertising": 1.0, "culture": 1.0}
        selected, stats = curriculum.select_curriculum(self._items(), weights, 100)
        self.assertEqual(len(selected), 100)
        self.assertEqual(sum(stats["counts"].values()), 100)
        self.assertGreater(stats["counts"]["music"], stats["counts"]["social"])
        self.assertEqual(len({row["text"] for row in selected}), 100)

    def test_weights_use_coverage_not_cross_source_scores(self):
        document = {
            "id": "snapshot-weights",
            "created_at": 1000.0,
            "domains": {
                "music": [
                    {"score": 0.1, "source": "a", "observed_at": 999.0}
                    for _ in range(60)
                ],
                "social": [
                    {"score": 1.0, "source": "b", "observed_at": 999.0}
                    for _ in range(5)
                ],
                "advertising": [],
                "culture": [],
            },
        }
        profile = curriculum.aggregate_profile(document, now=1001.0)
        # The 60-record domain also needs two distinct sources.
        profile["domains"]["music"]["sources"] = 2
        weights = curriculum.domain_weights(profile)
        self.assertGreater(weights["music"], weights["social"])
        self.assertEqual(weights["advertising"], 1.0)
        self.assertEqual(weights["culture"], 1.0)
        profile["stale"] = True
        stale = curriculum.domain_weights(profile)
        self.assertLess(stale["music"], weights["music"])
        self.assertGreater(stale["music"], 1.0)

    def test_classification_matches_domain_content(self):
        self.assertEqual(curriculum.classify_item({"product": "Tape"}), "advertising")
        self.assertEqual(curriculum.classify_item({"platform": "TikTok"}), "social")
        self.assertEqual(curriculum.classify_item({"genre": "pop"}), "music")
        self.assertEqual(curriculum.classify_item({"note": "x"}), "culture")

    def test_promotion_requires_a_measured_win(self):
        win = curriculum.decide_promotion(1.0, 1.2)
        self.assertTrue(win["promote"])
        self.assertEqual(win["reason"], "improved_on_frozen_holdout")
        noise = curriculum.decide_promotion(1.19, 1.2)
        self.assertFalse(noise["promote"])
        first = curriculum.decide_promotion(1.0, None)
        self.assertTrue(first["promote"])
        self.assertEqual(first["reason"], "no_incumbent_measurement")
        unmeasured = curriculum.decide_promotion(None, 1.2)
        self.assertFalse(unmeasured["promote"])
        bootstrap = curriculum.decide_promotion(None, None)
        self.assertTrue(bootstrap["promote"])
        self.assertEqual(bootstrap["reason"], "bootstrap_without_measurement")


class ClosedLoopTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        os.environ["MAXCORE_FAST_MODEL_DIR"] = str(Path(self.temp.name) / "state")

    def tearDown(self):
        os.environ.pop("MAXCORE_FAST_MODEL_DIR", None)

    def _train(self, name):
        return train_fast(output_dir=Path(self.temp.name) / "state" / "runs" / name, **TINY)

    def test_training_run_reports_a_frozen_holdout_and_curriculum(self):
        report = self._train("loop")
        self.assertGreater(report["holdout"]["records"], 0)
        self.assertGreater(report["holdout"]["characters"], 0)
        self.assertGreater(report["holdout"]["bits_per_character"], 0)
        self.assertEqual(report["curriculum"]["selected"], 128)
        self.assertEqual(
            report["curriculum"]["policy"], "awareness-domain-budget-v1"
        )
        self.assertIn(report["awareness_profile"]["source"], {"live", "cached", "neutral"})
        self.assertFalse(report["trained_checkpoint_loaded"])

        _, holdout = curriculum.split_holdout(load_items(10000), ratio=0.15)
        adapter = FastModelAdapter(Path(report["checkpoint_path"]))
        texts = [row["text"] for row in holdout]
        first = curriculum.measure_holdout(adapter.model, adapter.tokenizer, texts, 64)
        second = curriculum.measure_holdout(adapter.model, adapter.tokenizer, texts, 64)
        self.assertEqual(first["bits_per_character"], second["bits_per_character"])
        self.assertAlmostEqual(
            first["bits_per_character"],
            report["holdout"]["bits_per_character"],
            places=6,
        )

    def test_service_rejects_a_candidate_that_does_not_improve(self):
        champion = self._train("champion")
        publish_champion(champion, cycle=1)
        champion_bpc = champion["holdout"]["bits_per_character"]

        worse = json.loads(json.dumps(champion))
        worse["run_id"] = "worse-candidate"
        worse["holdout"]["bits_per_character"] = champion_bpc * 2
        on_ready = Mock()
        service = FastTrainService(engine_factory=Mock(), on_ready=on_ready)
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=worse,
        ):
            service.start(**TINY)
            service._thread.join(60)

        status = service.status()
        self.assertFalse(on_ready.called)
        self.assertTrue(status["loaded"])
        self.assertEqual(status["champion"]["run_id"], champion["run_id"])
        self.assertFalse(status["last_candidate"]["decision"]["promote"])
        self.assertEqual(status["rejections"], 1)
        self.assertEqual(status["promotions"], 0)

    def test_service_adopts_a_new_baseline_when_the_evaluation_changes(self):
        champion = self._train("champion")
        publish_champion(champion, cycle=1)
        candidate = self._train("candidate")
        candidate["holdout"]["bits_per_character"] = (
            champion["holdout"]["bits_per_character"] * 2
        )
        candidate["holdout"]["fingerprints_sha256"] = "f" * 64

        on_ready = Mock()
        service = FastTrainService(engine_factory=Mock(), on_ready=on_ready)
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=candidate,
        ):
            service.start(**TINY)
            service._thread.join(60)

        status = service.status()
        self.assertTrue(on_ready.called)
        self.assertEqual(status["champion"]["run_id"], candidate["run_id"])
        self.assertEqual(
            status["last_candidate"]["decision"]["reason"],
            "evaluation_basis_changed",
        )

    def test_service_promotes_a_measured_improvement(self):
        champion = self._train("champion")
        publish_champion(champion, cycle=1)
        champion_bpc = champion["holdout"]["bits_per_character"]
        candidate = self._train("candidate")
        candidate["holdout"]["bits_per_character"] = champion_bpc * 0.5

        on_ready = Mock()
        service = FastTrainService(engine_factory=Mock(), on_ready=on_ready)
        with patch(
            "ai_model.training.fast_awareness_train.train_fast",
            return_value=candidate,
        ):
            service.start(**TINY)
            service._thread.join(60)

        status = service.status()
        self.assertTrue(on_ready.called)
        self.assertEqual(status["champion"]["run_id"], candidate["run_id"])
        self.assertTrue(status["last_candidate"]["decision"]["promote"])
        self.assertEqual(status["promotions"], 1)
        self.assertEqual(status["rejections"], 0)
        pointer = json.loads(
            (Path(self.temp.name) / "state" / "champion.json").read_text()
        )
        self.assertEqual(pointer["run_id"], candidate["run_id"])
        latest = json.loads(
            (Path(self.temp.name) / "state" / "latest.json").read_text()
        )
        self.assertEqual(latest["run_id"], candidate["run_id"])


if __name__ == "__main__":
    unittest.main()
