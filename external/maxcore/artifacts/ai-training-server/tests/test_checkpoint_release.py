import ast
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ai_model.model.checkpoint_release import prepare_checkpoint, CheckpointUnavailable

PREFIX = "external/maxcore/artifacts/ai-training-server/ai_model/weights/"


class CheckpointReleaseTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.weights = self.root / PREFIX
        self.weights.mkdir(parents=True)
        self.content = b"pinned test artifact bytes"
        self.write_manifest(self.content)

    def write_manifest(self, content):
        digest = hashlib.sha256(content).hexdigest()
        self.manifest = {
            "schemaVersion": 2, "path": PREFIX + "model.pt",
            "bytes": len(content), "sha256": digest,
            "capability": "numerical-inference", "qualityClaim": "not-evaluated",
        }
        (self.weights / "model.release.json").write_text(json.dumps(self.manifest))

    def test_verifies_materialized_checkpoint(self):
        (self.weights / "model.pt").write_bytes(self.content)
        self.assertEqual(prepare_checkpoint(self.weights).read_bytes(), self.content)

    def test_bad_active_checkpoint_is_preserved_and_rejected(self):
        active = self.weights / "model.pt"
        active.write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            prepare_checkpoint(self.weights)
        self.assertEqual(active.read_bytes(), b"wrong")

    def test_supplied_artifact_requires_the_same_release_digest(self):
        supplied = self.root / "supplied.pt"
        supplied.write_bytes(self.content)
        self.assertEqual(prepare_checkpoint(self.weights, supplied_path=supplied), supplied)
        supplied.write_bytes(b"different")
        with self.assertRaises(ValueError):
            prepare_checkpoint(self.weights, supplied_path=supplied)

    def test_rejects_the_removed_git_lfs_pointer_manifest(self):
        self.manifest["schemaVersion"] = 1
        self.manifest["sourcePath"] = PREFIX + "model.corrupt"
        self.manifest["sourceGitBlob"] = "0" * 40
        (self.weights / "model.release.json").write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(ValueError, "Invalid inference checkpoint release manifest"):
            prepare_checkpoint(self.weights)

    def test_missing_bytes_block_before_model_or_gpu_allocation(self):
        tree = ast.parse((ROOT / "server.py").read_text())
        node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_init_ai_model")
        legacy = Mock(side_effect=AssertionError("Missing bytes must not allocate a model"))
        scope = {"os": os, "Path": Path, "__file__": str(self.weights.parents[1] / "server.py"),
                 "_init_legacy_ai_model": legacy, "_model_ready": True}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "startup", "exec"), scope)
        with patch.dict(os.environ, {"MAXCORE_SERVING_RELEASE": "legacy"}):
            scope["_init_ai_model"]()
        self.assertFalse(scope["_model_ready"])
        self.assertIn("CheckpointUnavailable", scope["_model_init_error"])
        self.assertIn("MAXCORE_CHECKPOINT_PATH", scope["_serving_release_status"]["error"])
        legacy.assert_not_called()

    def test_verified_archive_loads_complete_tensor_state_for_numerical_execution(self):
        import torch
        from ai_model.media_contract import load_checkpoint_archive, load_complete_checkpoint
        trained = torch.nn.Linear(2, 1)
        with torch.no_grad():
            trained.weight.fill_(2)
            trained.bias.fill_(1)
        source = self.weights / "model.pt"
        torch.save({"model_state_dict": trained.state_dict()}, source)
        self.write_manifest(source.read_bytes())
        checkpoint = load_checkpoint_archive(prepare_checkpoint(self.weights))
        restored = torch.nn.Linear(2, 1)
        load_complete_checkpoint(restored, checkpoint["model_state_dict"])
        self.assertEqual(restored(torch.tensor([[3., 4.]])).item(), 15.)
        with self.assertRaisesRegex(ValueError, "Incompatible checkpoint"):
            load_complete_checkpoint(restored, {"weight": trained.weight})


if __name__ == "__main__":
    unittest.main()
