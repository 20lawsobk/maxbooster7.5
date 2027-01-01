"""MaxCore's training system teaches the creative model, and only better versions serve."""
import json
import re
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ai_model import studio
from ai_model.studio import engine as engines, training
from ai_model.studio.model import StudioModel

pytestmark = pytest.mark.skipif(not engines.node_binary(), reason="Node.js writes the lessons")


class Storage:
    """The part of MaxCore's storage that keeps a trained version."""

    def __init__(self):
        self.is_available, self.values = True, {}

    def set(self, key, value):
        self.values[key] = value
        return True

    def get(self, key):
        return self.values.get(key)


@pytest.fixture(autouse=True)
def desk(tmp_path, monkeypatch):
    folder = tmp_path / "models"
    monkeypatch.setenv("MAXCORE_STUDIO_DIR", str(folder))
    storage = Storage()
    monkeypatch.setattr(training, "_storage", lambda: storage)
    monkeypatch.setattr(training, "owner_records", lambda: [])
    monkeypatch.setattr(training, "EXAM", 0.002)
    return SimpleNamespace(folder=folder, storage=storage)


OWN = [{"text": text, "source": f"owner-admin:social:{i}"} for i, text in enumerate((
    "Rust on the strings again. The old amp hums and I let it. Come sit with me on the porch.",
    "Four strings, one amp, a lot of rust. That is the whole band tonight.",
    "The amp was cold, the strings were rust, and the take was the first one. Leave it like that."))]
quiet = Mock(current_snapshot=Mock(return_value=None))


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    """One real, short cycle with a text of the owner in it."""
    folder = tmp_path_factory.mktemp("studio") / "models"
    seen = []
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MAXCORE_STUDIO_DIR", str(folder))
        patch.setattr(training, "_storage", lambda: None)
        patch.setattr(training, "EXAM", 0.002)
        report = training.train_studio(engine=quiet, steps=20, max_records=200, epochs=1, records=OWN, tell=seen.append)
    return report, seen


def test_a_cycle_teaches_the_model_and_measures_both_versions(run):
    report, seen = run
    assert report["steps"] == 20 and report["learned_from"] == StudioModel(studio.SHIPPED).checkpoint_sha256
    assert report["curriculum"]["owner_pieces"] >= 2 and report["curriculum"]["customer_pieces"] == 0
    assert report["holdout"]["bits_per_character"] > 0 and set(report["holdout"]["by_kind"]) >= {"text", "promo", "chain", "music", "picture", "film"}
    # It met the owner's words for the first time, and it understands them better afterwards.
    assert report["new_words"] > 0
    before, after = report["owner_loss"]
    assert after < before
    assert [s["stage"] for s in seen][0] == "examined" and seen[-1]["stage"] == "done"


def test_the_new_version_can_do_its_whole_job(run):
    model = StudioModel(run[0]["checkpoint_path"], run[0])
    assert model.check()["passed"] is True
    assert model.status()["run_id"] == run[0]["run_id"]
    # Everything the old version knew keeps its place, so nothing it learned is lost.
    old = json.loads(studio.SHIPPED.read_text())["vocab"]
    assert json.loads(model.path.read_text())["vocab"][:len(old)] == old


def test_only_a_clearly_better_version_is_served():
    kinds = {"text": 0.36, "music": 0.43}
    report = lambda loss, **by_kind: {"champion_holdout": {"loss": 0.40, "bits_per_character": 0.15, "by_kind": kinds},
                                      "holdout": {"loss": loss, "bits_per_character": 0.14, "by_kind": {**kinds, **by_kind}},
                                      "owner_loss": (None, None)}
    assert training.judge(report(0.38), 0.01)["promote"] is True
    assert training.judge(report(0.399), 0.01)["promote"] is False
    worse = training.judge(report(0.30, music=0.50), 0.01)
    assert (worse["promote"], worse["reason"]) == (False, "worse_at_music")
    owner = {**report(0.401), "owner_loss": (4.0, 2.0)}
    assert training.judge(owner, 0.01)["reason"] == "learned_the_owners_texts"


def _promote(report, desk):
    """Move the short run into this test's folder and make it the champion."""
    import shutil
    from pathlib import Path
    home = desk.folder / "runs" / report["run_id"]
    shutil.copytree(Path(report["checkpoint_path"]).parent, home)
    return training.publish({**report, "checkpoint_path": str(home / "model.json")}, 1)


def test_a_promoted_version_survives_a_new_machine(run, desk):
    report = run[0]
    assert training.best_model().path == studio.SHIPPED
    champion = _promote(report, desk)
    assert champion["kept_in_storage"] is True
    assert training.best_model().checkpoint_sha256 == report["checkpoint_sha256"]
    import shutil
    shutil.rmtree(desk.folder)
    assert training.best_model().checkpoint_sha256 == report["checkpoint_sha256"]


def test_work_planned_with_the_version_before_is_still_finished(run, desk):
    shipped = StudioModel(studio.SHIPPED)
    _promote(run[0], desk)
    assert training.best_model().continues(shipped.checkpoint_sha256)
    assert not training.best_model().continues("0" * 64)


def test_a_damaged_version_is_never_served(run, desk):
    champion = _promote(run[0], desk)
    desk.storage.values.clear()
    with open(champion["checkpoint"], "a") as file:
        file.write(" ")
    assert training.best_model().path == studio.SHIPPED


def test_a_release_that_ships_another_model_wins_over_old_learning(run, desk, monkeypatch, tmp_path):
    _promote(run[0], desk)
    other = tmp_path / "model.json"
    other.write_text(studio.SHIPPED.read_text() + "\n")
    monkeypatch.setattr(training, "SHIPPED", other)
    assert training.best_model().path == other


def test_own_texts_are_learned_and_the_models_own_style_is_not():
    known = {("play", "it", "again", "and")}
    lines = training.own_lines([
        *OWN, *OWN,
        {"text": "too short", "source": "x"},
        {"text": "\u00c9coute la chanson que nous avons faite pour toi ce soir", "source": "x"},
        {"text": "Play it again and", "source": "x"},
        {"text": "See https://example.test/private and call me about the studio night we planned", "source": "owner-admin:scripts:1"},
    ], known)
    assert len(lines) == 5
    assert all(re.match(r"(?:caption|post|promo) sound plain: ", line) for line in lines)
    # A text that opens, tells and asks is also learned as the whole script it is.
    assert ("promo sound plain: Rust on the strings again. / The old amp hums and I let it. / Come sit with me on the porch."
            in lines)
    assert "example.test" not in "".join(lines)


def test_what_belongs_to_one_song_or_one_person_is_not_taught():
    words = {w.lower() for text in OWN for w in re.findall(r"[A-Za-z]+", text["text"])} - {"rust", "amp"}
    lines = training.own_lines([
        *OWN,
        {"text": "We cut this one with Darnell on Gratiot and let it be the first one.", "source": "x"},
        {"text": "This one is out now and the first 500 of you come sit with me.", "source": "x"},
    ], None, words | set("we cut this with on let be out now and of you".split()))
    told = " ".join(lines)
    assert "Darnell" not in told and "500" not in told and "out now" not in told
    # Words that keep coming back are the owner's own style, and they are learned.
    assert told.count("rust") + told.count("Rust") >= 3


def test_the_loop_rests_when_nothing_changed_and_stops_when_asked(desk, monkeypatch):
    calls = []
    real = training.train_studio

    def once(**options):
        calls.append(options)
        return real(**{**options, "steps": 20, "max_records": 200, "epochs": 1})

    monkeypatch.setattr(training, "train_studio", once)
    ready = Mock()
    service = training.StudioTrainService(lambda: quiet, on_ready=ready, continuous=False, min_gain=0.5)
    assert service.start()["started"] is True
    service._thread.join(120)
    status = service.status()
    assert status["cycle"] == 1 and status["last_error"] is None, status
    assert status["last_candidate"]["decision"]["promote"] is False
    ready.assert_not_called()
    # The same lessons, the same weights and no new text of the owner: no second run.
    second = training.StudioTrainService(lambda: quiet, continuous=False)
    second.start()
    second._thread.join(60)
    assert second.status()["training"] == "up_to_date" and second.status()["cycle"] == 1
    assert calls[0]["force"] is False


def test_lessons_are_written_under_the_servers_small_node_heap(monkeypatch, tmp_path):
    # Max Booster starts MaxCore with a small Node heap for its helpers (NODE_OPTIONS), and every child inherits it.
    # A cycle's lessons need more; with the inherited heap the writer ran out of memory and no cycle ever trained.
    monkeypatch.setenv("NODE_OPTIONS", "--max-old-space-size=48")
    about = training._lessons(tmp_path / "practice", vocab=training.HERE / "core/model/model.json", seed="small-heap",
                              much=0.2, scripts=1.3, campaigns=1.5)
    assert about["pieces"] > 50_000 and (tmp_path / "practice" / "tokens.bin").stat().st_size == about["tokens"] * 2


def test_a_run_ends_at_once_when_the_server_stops(monkeypatch):
    stop = threading.Event()
    threading.Timer(4, stop.set).start()
    started = time.monotonic()
    with pytest.raises(training.Stopped):
        training.train_studio(engine=quiet, steps=5000, max_records=200, epochs=1, stop=stop)
    assert time.monotonic() - started < 30
    assert not list((training.state_directory() / "runs").iterdir())
