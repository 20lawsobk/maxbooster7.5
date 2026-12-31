"""Training on several cores gives the same model as on one, only sooner."""
import json
from pathlib import Path
import subprocess
import sys

import pytest

from ai_model import studio
from ai_model.studio import engine as engines, training

HERE = Path(studio.__file__).resolve().parent
pytestmark = pytest.mark.skipif(not engines.node_binary(), reason="Node.js writes the lessons")


def test_two_cores_learn_the_same_as_one(tmp_path):
    words = tmp_path / "vocab.json"
    words.write_text(json.dumps(json.loads(studio.SHIPPED.read_text(encoding="utf-8"))["vocab"]), encoding="utf-8")
    training._lessons(tmp_path / "practice", vocab=words, seed="cores", much=0.01)
    training._lessons(tmp_path / "exam", vocab=tmp_path / "practice" / "vocab.json", seed="cores-exam", much=0.004)
    after = {}
    for cores in (1, 2):
        done = subprocess.run([sys.executable, str(HERE / "train_run.py"), "--base", str(studio.SHIPPED), "--practice",
                               str(tmp_path / "practice"), "--exam", str(tmp_path / "exam"), "--out", str(tmp_path / f"{cores}.json"),
                               "--steps", "24", "--seed", "3", "--workers", str(cores)], capture_output=True, text=True, timeout=300)
        assert done.returncode == 0, done.stderr[-400:]
        after[cores] = json.loads(done.stdout.strip().splitlines()[-1])["after"]
    assert abs(after[1]["loss"] - after[2]["loss"]) < 2e-3
    for kind, loss in after[1]["by_kind"].items():
        assert abs(loss - after[2]["by_kind"][kind]) < 5e-3, kind


def test_the_number_of_cores_can_be_set(monkeypatch):
    monkeypatch.setattr(training, "_cores", lambda: 8)
    monkeypatch.delenv("MAXCORE_STUDIO_TRAIN_CORES", raising=False)
    assert training.train_cores() == 4
    monkeypatch.setenv("MAXCORE_STUDIO_TRAIN_CORES", "7")
    assert training.train_cores() == 7
    monkeypatch.setenv("MAXCORE_STUDIO_TRAIN_CORES", "99")
    assert training.train_cores() == 8
