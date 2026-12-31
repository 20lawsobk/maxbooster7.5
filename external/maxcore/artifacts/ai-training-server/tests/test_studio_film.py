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
