"""Reader behavior for raw reports and App Storage pointers."""
import importlib.util
import hashlib
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/testing/report_artifacts.py"
SPEC = importlib.util.spec_from_file_location("report_artifacts_under_test", SCRIPT)
ARTIFACTS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ARTIFACTS)


class ReportArtifactReaderTests(unittest.TestCase):
    def test_raw_local_report_is_read_and_hashed_without_storage(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_bytes(b'{"items":[1,2,3]}\n')
            self.assertEqual(ARTIFACTS.read_bytes(path), path.read_bytes())
            self.assertEqual(ARTIFACTS.sha256(path), hashlib.sha256(path.read_bytes()).hexdigest())

    def test_pointer_is_not_returned_as_report_content_when_it_cannot_be_resolved(self):
        pointer = b'{"$maxboosterArtifact":{"schemaVersion":1}}\n'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_bytes(pointer)
            with self.assertRaises(RuntimeError):
                ARTIFACTS.read_bytes(path)
            self.assertEqual(path.read_bytes(), pointer)


if __name__ == "__main__":
    unittest.main()
