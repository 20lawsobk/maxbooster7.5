import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from ai_model.model.candidate_serving import create_candidate_adapter
from ai_model.training.candidate_benchmark import benchmark
from ai_model.training.candidate_corpus import smoke_records, validate_custom_candidate_records
from ai_model.training.candidate_custom_llm import train_custom_candidate
from ai_model.training.candidate_registry import eligibility, register_runtime, verify_bundle
from ai_model.training.rights_receipts import (
    OWNER_ADMIN_GRANT,
    make_training_record,
)


def file_sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class CustomCandidateTests(unittest.TestCase):
    def test_bounded_rights_gated_train_load_generate_and_evaluate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            corpus = root / "corpus.json"
            holdout = root / "holdout.json"
            corpus.write_text(json.dumps({"schema": 1, "records": smoke_records()}, sort_keys=True))
            holdout.write_text(json.dumps({
                "schema": 1,
                "frozen": True,
                "decoding": {"method": "greedy"},
                "cases": [{
                    "id": "custom-smoke-probe",
                    "prompt": "Describe the amber comet above a distant orchard.",
                    "max_new_tokens": 4,
                }],
            }, sort_keys=True))
            candidates = root / "candidate_runs"
            registry = root / "candidate_registry"
            with patch("ai_model.training.candidate_lifecycle.CANDIDATES", candidates), \
                 patch("ai_model.training.candidate_registry.CANDIDATES", candidates), \
                 patch("ai_model.training.candidate_registry.REGISTRY", registry), \
                 patch("torch.Tensor.backward", side_effect=AssertionError("Torch autograd forbidden")):
                report = train_custom_candidate(
                    corpus, file_sha256(corpus), holdout, file_sha256(holdout),
                    "custom-smoke-one-step", steps=1, lr=0.0003, context_bytes=128,
                    width=128, layers=2, heads=4, expansion=2,
                )

                run = candidates / "custom-smoke-one-step"
                self.assertEqual(report["architecture"], "maxcore-custom-transformer-v1")
                self.assertEqual(report["model_config"], {
                    "width": 128, "layers": 2, "heads": 4, "expansion": 2,
                })
                self.assertTrue(report["smoke_only"])
                self.assertTrue(report["backend_exclusive"])
                self.assertEqual(report["training_backend_scope"], "manual-digital-v1")
                self.assertGreater(report["gemm_backward_calls"], 0)

                fingerprints, _, _ = verify_bundle(run)
                self.assertTrue(fingerprints["runtime_eligible"])
                self.assertFalse(fingerprints["quality_eligible"])
                self.assertEqual(register_runtime(run), register_runtime(run))
                self.assertFalse((registry / "selected.json").exists())
                self.assertFalse(eligibility(run)["eligible"])

                adapter = create_candidate_adapter(
                    run,
                    runtime_only=True,
                    require_exclusive_backend=True,
                    require_exclusive_training=True,
                )
                self.assertTrue(adapter.inference_backend_exclusive)
                self.assertTrue(adapter.training_backend_exclusive)
                output = adapter.generate(
                    "Describe the amber comet", max_new_tokens=4, seed=19, min_length=0,
                )
                self.assertIsInstance(output, str)
                self.assertFalse(output.startswith("Describe the amber comet"))

                evaluation = benchmark(
                    run / "candidate.pt", holdout, file_sha256(holdout), root / "evaluation.json",
                )
                self.assertTrue(evaluation["protocol_conformant"])
                self.assertEqual(evaluation["checkpoint_sha256"], report["checkpoint_sha256"])
                self.assertEqual(len(evaluation["records"]), 1)
                self.assertFalse(evaluation["promotion_eligible"])
                self.assertFalse((registry / "selected.json").exists())

    def test_rejects_license_labels_without_source_rights_proof(self):
        third_party_labeled = [{
            "text": "A licensed-looking record that is not a MaxCore rights receipt.",
            "license": "CC0-1.0",
            "private": False,
            "source": "https://example.invalid/dataset",
            "author": "Unverified source",
            "purpose": "training",
        }]
        with self.assertRaisesRegex(ValueError, "license labels alone are insufficient"):
            validate_custom_candidate_records(third_party_labeled)

        fake_owner_receipt = [{
            **third_party_labeled[0],
            "provenance_type": "maxcore_owner_admin_output",
            "internal_provenance": {"receipt": "invalid"},
        }]
        with patch("ai_model.training.rights_receipts.verify_training_record", return_value=False):
            with self.assertRaisesRegex(ValueError, "rights receipt is invalid"):
                validate_custom_candidate_records(fake_owner_receipt)

    def test_accepts_only_a_valid_owner_training_receipt(self):
        with patch.dict(os.environ, {"AI_SERVER_KEY": "test-only-rights-key"}):
            record = make_training_record(
                "Owner-authored text for a rights-gate unit test.",
                source_id="owner:custom-llm-test",
                provenance_type="maxcore_owner_admin_output",
                grant=OWNER_ADMIN_GRANT,
                key_id="env-admin",
                author="Owner",
            )
            self.assertEqual(
                validate_custom_candidate_records([record]),
                "signed-owner-or-simulation",
            )

    def test_signed_owner_corpus_trains_without_quality_promotion(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.dict(os.environ, {"AI_SERVER_KEY": "test-only-training-key"}):
            root = Path(directory)
            corpus = root / "owner-corpus.json"
            holdout = root / "owner-holdout.json"
            record = make_training_record(
                "The owner wrote a purple comet above the north ridge.",
                source_id="owner:custom-llm-integration-test",
                provenance_type="maxcore_owner_admin_output",
                grant=OWNER_ADMIN_GRANT,
                key_id="env-admin",
                author="Owner",
            )
            corpus.write_text(json.dumps({"schema": 1, "records": [record]}, sort_keys=True))
            holdout.write_text(json.dumps({
                "schema": 1,
                "frozen": True,
                "source": "separate-synthetic-holdout-v1",
                "cycle": 7,
                "decoding": {"method": "greedy"},
                "cases": [{
                    "id": "owner-rights-probe",
                    "prompt": "Describe an amber boat below the city wall.",
                    "expected": "Choose a careful route while preserving resources.",
                    "max_new_tokens": 4,
                }],
            }, sort_keys=True))
            state = root / "model_state"
            candidates = state / "candidate_runs"
            registry = state / "candidate_registry"
            with patch.dict(os.environ, {"MAXCORE_MODEL_STATE_DIR": str(state)}), \
                 patch("ai_model.training.candidate_lifecycle.CANDIDATES", candidates), \
                 patch("ai_model.training.candidate_registry.CANDIDATES", candidates), \
                 patch("ai_model.training.candidate_registry.REGISTRY", registry):
                report = train_custom_candidate(
                    corpus, file_sha256(corpus), holdout, file_sha256(holdout),
                    steps=1, context_bytes=128,
                    width=128, layers=2, heads=4, expansion=2,
                )
                self.assertEqual(report["status"], "candidate_trained_unreviewed", report)
                run = candidates / report["run_id"]
                candidate_report = json.loads((run / "report.json").read_text())
                fingerprints, _, manifest = verify_bundle(run)
                self.assertEqual(report["status"], "candidate_trained_unreviewed")
                self.assertFalse(candidate_report["smoke_only"])
                self.assertTrue(fingerprints["runtime_eligible"])
                self.assertFalse(fingerprints["quality_eligible"])
                self.assertEqual(
                    manifest["records"][0]["provenance_type"],
                    "maxcore_owner_admin_output",
                )
                self.assertFalse(eligibility(run)["eligible"])
                self.assertFalse((registry / "selected.json").exists())
                adapter = create_candidate_adapter(
                    run, runtime_only=True, require_exclusive_backend=True,
                    require_exclusive_training=True,
                )
                self.assertTrue(adapter.inference_backend_exclusive)
                self.assertTrue(adapter.training_backend_exclusive)
                evaluation = benchmark(
                    run / "candidate.pt", holdout, file_sha256(holdout), root / "owner-evaluation.json",
                )
                self.assertTrue(evaluation["protocol_conformant"])
                self.assertFalse(evaluation["promotion_eligible"])
                self.assertFalse((registry / "selected.json").exists())

    def test_requires_a_pinned_frozen_holdout_before_training(self):
        with self.assertRaisesRegex(ValueError, "frozen holdout is required"):
            train_custom_candidate(
                "missing-corpus.json", "0" * 64, None, None, "missing-holdout",
            )


if __name__ == "__main__":
    unittest.main()
