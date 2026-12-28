"""Only songs with no conditions on use may be heard in customer work."""
import importlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from ai_model.audio import rights  # noqa: E402
from workers import seed_audio_dataset as seeding  # noqa: E402

FREE = {"allow_commercial_use": 1, "allow_derivatives": 1,
        "require_attribution": 0, "require_share_alike": 0}


class Store:
    is_available = True

    def __init__(self, data=None):
        self.data = dict(data or {})

    def get(self, key):
        return self.data.get(key)

    def set(self, key, value):
        self.data[key] = json.loads(json.dumps(value))


@pytest.mark.parametrize("change", [
    {"allow_commercial_use": 0}, {"allow_derivatives": 0},
    {"require_attribution": 1}, {"require_share_alike": 1},
    {"allow_commercial_use": None}, {"allow_commercial_use": "maybe"},
])
def test_any_condition_or_unknown_answer_keeps_a_song_out(change):
    assert rights.dataset_row_is_cleared(FREE)
    assert not rights.dataset_row_is_cleared({**FREE, **change})


@pytest.mark.parametrize("licence,cleared", [
    ("CC0 1.0", True), ("cc0", True), ("Public Domain", True), ("CC0 1.0 Universal", True),
    ("CC BY 4.0", False), ("CC BY-SA 3.0", False), ("CC BY-NC-SA 4.0", False),
    ("3", False), ("", False), (None, False), ("Not CC0", False),
])
def test_licence_names(licence, cleared):
    assert rights.licence_has_no_conditions(licence) is cleared


def test_own_renders_are_cleared_unless_made_from_an_uncleared_song():
    songs = {1: {"source": "huggingface:x", "license": "7"},
             2: {"source": "huggingface:x", "rights": FREE},
             3: {"source": "flywheel", "derived_from": 1}}
    check = lambda sample: rights.sample_is_cleared(sample, songs.get)  # noqa: E731
    assert check({"source": "flywheel", "derived_from": None})
    assert check({"source": "flywheel", "derived_from": 2})
    assert not check({"source": "flywheel", "derived_from": 1})
    assert not check({"source": "flywheel", "derived_from": 3})
    assert not check({"source": "flywheel", "derived_from": 99})
    assert not check({"source": "librosa:bundled-examples", "license": "CC0 1.0"})
    looped = {4: {"source": "flywheel", "derived_from": 4}}
    assert not rights.sample_is_cleared(looped[4], looped.get)


def test_undecided_songs_are_never_offered():
    index = [{"idx": 0}, {"idx": 1, "cleared": False}, {"idx": 2, "cleared": True},
             {"idx": 3, "cleared": "true"}, None]
    assert [entry["idx"] for entry in rights.cleared_entries(index)] == [2]


def _rows(flags):
    return [{"audio": [{"src": f"https://songs.example.test/{i}.mp3"}], "title": f"song {i}",
             "genres": [], "license": 3, **flag} for i, flag in enumerate(flags)]


def test_seeding_downloads_cleared_songs_only_and_resumes(monkeypatch):
    rows = _rows([{**FREE, "allow_commercial_use": 0}, FREE, {**FREE, "require_attribution": 1}, FREE])
    downloads = []
    monkeypatch.setattr(seeding, "_hf_rows_available", lambda: True)
    monkeypatch.setattr(seeding, "_fetch_hf_rows", lambda offset, length: rows[offset:offset + length])
    monkeypatch.setattr(seeding, "_http_get", lambda url, timeout=60: downloads.append(url) or b"x")
    monkeypatch.setattr(seeding, "_transcode", lambda raw: b"mp3")
    monkeypatch.setattr(seeding, "_estimate_bpm_key", lambda raw: (100.0, "C major"))
    store = Store()
    first = seeding.seed(store, count=1)
    assert first["stored"] == 1 and first["skipped_for_rights"] == 1
    second = seeding.seed(store, count=1)
    assert second["stored"] == 1 and second["skipped_for_rights"] == 1
    assert downloads == ["https://songs.example.test/1.mp3", "https://songs.example.test/3.mp3"]
    meta = store.get("mb:dataset:audio:meta")
    assert [entry["cleared"] for entry in meta["index"]] == [True, True]
    assert store.get("mb:dataset:audio:chunk:0")["rights"] == FREE


def test_an_unreachable_dataset_adds_nothing(monkeypatch):
    monkeypatch.setattr(seeding, "_hf_rows_available", lambda: False)
    monkeypatch.setattr(seeding, "_librosa_row_bytes",
                        lambda key: pytest.fail("example clips must not be used"))
    store = Store()
    assert seeding.seed(store, count=3)["stored"] == 0
    assert store.get("mb:dataset:audio:meta")["index"] == []


def test_entries_added_during_a_seeding_run_survive(monkeypatch):
    store = Store()
    seeding.append_sample(store, {"source": "flywheel"}, cleared=True)

    def transcode(raw):
        seeding.append_sample(store, {"source": "flywheel"}, cleared=True)
        return b"mp3"

    monkeypatch.setattr(seeding, "_hf_rows_available", lambda: True)
    monkeypatch.setattr(seeding, "_fetch_hf_rows", lambda offset, length: _rows([FREE])[offset:])
    monkeypatch.setattr(seeding, "_http_get", lambda url, timeout=60: b"x")
    monkeypatch.setattr(seeding, "_transcode", transcode)
    monkeypatch.setattr(seeding, "_estimate_bpm_key", lambda raw: (100.0, "C major"))
    seeding.seed(store, count=1, replace=True)
    index = store.get("mb:dataset:audio:meta")["index"]
    assert [entry["idx"] for entry in index] == [0, 1, 2]
    assert [entry["source"] for entry in index].count("flywheel") == 2


def test_module_can_be_imported_without_audio_libraries():
    assert importlib.reload(rights).cleared_entries(None) == []
