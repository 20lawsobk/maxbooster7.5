"""Whole films from the creative model: what MaxCore's video routes get back, and when they go the older way."""
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from ai_model import studio
from ai_model.generation.request_notes import request_notes
from ai_model.studio import engine as engines
from ai_model.studio import media

MODEL = Path(studio.__file__).resolve().parent / "core/model/model.json"
pytestmark = pytest.mark.skipif(not shutil.which("node") or not shutil.which("ffmpeg"), reason="needs node and ffmpeg")


@pytest.fixture
def installed(monkeypatch, tmp_path):
    monkeypatch.setenv("MAXCORE_STUDIO_LOOK", "art")
    monkeypatch.setattr(studio, "_active", MODEL)
    yield
    engines.engine().close() if hasattr(engines.engine(), "close") else None


def streams(path):
    done = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height", "-show_entries",
                           "format=duration", "-of", "json", str(path)], capture_output=True, text=True, check=True)
    told = json.loads(done.stdout)
    return {s["codec_type"]: s for s in told["streams"]}, float(told["format"]["duration"])


def test_a_whole_film_has_the_size_length_words_and_sound_asked_for(installed, tmp_path):
    out = tmp_path / "film.mp4"
    notes = {}
    token = request_notes.set(notes)
    try:
        info = media.finished_film('Promo for my trap beat pack "Midnight Sleeve", 20% off until Friday', str(out), width=180, height=320,
                                   seconds=10, fps=24, seed="t", platform="tiktok", voice=True, name="Ava", mood="promotional",
                                   style="hip-hop", posts=[])
    finally:
        request_notes.reset(token)
    found, seconds = streams(out)
    assert (found["video"]["width"], found["video"]["height"]) == (180, 320) and "audio" in found
    assert abs(seconds - 10) < 0.06 and info["seconds"] == 10 and info["voice"]
    assert info["style"] == "trap", "what the idea says beats a general genre"
    assert any("20% off until Friday" in line for line in info["lines"])
    assert notes["creative_model_work"]["film"]["made"] == "whole"


def test_the_customers_words_stay_as_they_are_and_silence_stays_silent(installed, tmp_path):
    out = tmp_path / "quiet.mp4"
    words = ["Night Bus is out now.", "Play it on the ride home.", "Add it to your playlist."]
    info = media.finished_film("Reel for Night Bus", str(out), width=180, height=320, seconds=8, seed="q", script=words, voice=False,
                               audio=False, posts=[])
    found, _ = streams(out)
    assert info["lines"] == words and not info["voice"] and "audio" not in found
    shown = " ".join(c["text"] for c in info["captions"])
    assert "Night Bus is" in shown and "playlist." in shown


def test_switched_off_or_too_long_goes_the_older_way(installed, monkeypatch, tmp_path):
    out = str(tmp_path / "none.mp4")
    assert media.finished_film("A film", out, width=180, height=320, seconds=200) is None
    monkeypatch.setenv("MAXCORE_STUDIO_DIRECTOR", "off")
    assert media.finished_film("A film", out, width=180, height=320, seconds=10) is None and not Path(out).exists()


def test_a_direction_in_plain_words_changes_only_what_it_names(installed, tmp_path):
    out = tmp_path / "said.mp4"
    info = media.finished_film('Promo for my single "Rain"', str(out), width=180, height=320, seconds=12, seed="i", voice=True, posts=[],
                               change="no voice, 8 seconds")
    _, seconds = streams(out)
    assert not info["voice"] and abs(seconds - 8) < 0.06 and info["seconds"] == 8
    assert info["changed"] == ["8 seconds", "no voice"]


def test_a_finished_film_is_changed_piece_by_piece_and_has_the_look_and_presenter_asked_for(installed, tmp_path):
    first = tmp_path / "first.mp4"
    info = media.finished_film('Promo for my trap beat pack "Midnight Sleeve"', str(first), width=180, height=320, seconds=8, seed="e",
                               voice=True, posts=[], finish="noir", presenter="mira")
    assert info["look"] == "noir" and info["presenter"] == "mira"
    timeline = info["timeline"]
    assert timeline["video"] and timeline["voice"] and timeline["card"]
    second = tmp_path / "second.mp4"
    changed = media.finished_film("the same film", str(second), width=180, height=320, seconds=8, posts=[], timeline=timeline,
                                  edits=[{"op": "say", "id": "s1", "text": "Midnight Sleeve is here."}, {"op": "card", "ask": "Link in bio"}])
    assert len(changed["changed"]) == 2
    assert changed["lines"][0] == "Midnight Sleeve is here."
    assert changed["timeline"]["card"]["ask"] == "Link in bio"
    assert [shot["source"] for shot in changed["timeline"]["video"]] == [shot["source"] for shot in timeline["video"]]
    assert changed["look"] == "noir" and changed["presenter"] == "mira"
    assert streams(second)[1] == pytest.approx(8, abs=0.1)
    # A change the timeline does not know is the caller's mistake, not a reason for another kind of film.
    assert media.finished_film("the same film", str(tmp_path / "third.mp4"), width=180, height=320, seconds=8, posts=[],
                               timeline=timeline, edits=[{"op": "replace", "id": "v99", "object": "vinyl"}]) is None


def test_a_script_of_more_than_a_minute_is_a_film_in_chapters(installed, tmp_path):
    words = ("Release day is the one day your song is new to everyone. Most listeners decide in the first ten seconds. "
             "So the first ten seconds have to carry the whole idea. Put the hook up front. Put your name on the picture. ")
    script = ["# Why release day matters", words, words, "# What to post", words, words]
    out = tmp_path / "long.mp4"
    info = media.finished_film("How to release a single, by Max Booster", str(out), width=120, height=214, seconds=30, seed="l",
                               voice="kathleen", script=script, posts=[])
    assert [chapter["title"] for chapter in info["chapters"]][0] == "Why release day matters"
    assert len(info["chapters"]) >= 3 and info["seconds"] > 60 and info["voice"] is True
    assert info["chapters"][-1]["end"] == pytest.approx(info["seconds"], abs=0.01)
    kinds, length = streams(out)
    assert set(kinds) == {"video", "audio"} and length == pytest.approx(info["seconds"], abs=0.2)


def test_one_shot_instead_of_a_film_and_the_same_shot_made_longer(installed, tmp_path):
    out = tmp_path / "shot.mp4"
    info = media.finished_film("waves on a beach at dusk", str(out), width=120, height=214, seconds=4, seed="s", posts=[],
                               clip={"prompt": "waves on a beach at dusk", "move": "crane_up"})
    assert info["clip"]["kind"] == "text" and info["clip"]["shows"] == "ocean" and info["clip"]["move"] == "rise"
    assert info["cuts"] == [] and info["captions"] == [] and info["voice"] is False
    kinds, length = streams(out)
    assert set(kinds) == {"video", "audio"} and kinds["video"]["width"] == 120 and length == pytest.approx(4, abs=0.2)
    more = tmp_path / "more.mp4"
    longer = media.finished_film("", str(more), width=120, height=214, seconds=3, posts=[],
                                 clip={"extend": info["timeline"], "seconds": 3, "prompt": "it starts to rain"})
    assert longer["seconds"] == pytest.approx(7, abs=0.05) and longer["clip"]["longer"] == 1
    assert [shot["weather"] for shot in longer["timeline"]["video"] if shot.get("weather")] == ["rain"]
    assert streams(more)[1] == pytest.approx(7, abs=0.2)


def test_what_is_not_a_shot_is_not_made_as_one(installed, tmp_path):
    assert media.one_shot({"prompt": " a ", "seconds": 99, "move": "zoom_in", "first_file": "/nowhere.png", "sound": False}) == {
        "prompt": "a", "seconds": 20.0, "move": "push", "sound": False}
    assert media.one_shot({"move": "left"}) is None and media.one_shot("a shot") is None
    assert media.one_shot({"extend": {"ask": {}}}) is None
    assert media.finished_film("x", str(tmp_path / "no.mp4"), width=120, height=214, seconds=4, clip={"move": "left"}) is None
    assert not (tmp_path / "no.mp4").exists()
