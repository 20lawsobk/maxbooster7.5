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


def spoken(path, bursts=((0.3, 1.2), (1.9, 3.0), (3.8, 4.9)), seconds=5.6, rate=24000):
    """A recording with something like speech in it: buzzing stretches with pauses between them."""
    import math
    import struct
    import wave
    data = bytearray()
    for i in range(int(seconds * rate)):
        t = i / rate
        on = any(a <= t < b for a, b in bursts)
        value = 0.25 * math.sin(2 * math.pi * 140 * t) * (0.6 + 0.4 * math.sin(2 * math.pi * 5 * t)) + 0.1 * math.sin(2 * math.pi * 900 * t) if on else 0.0
        data += struct.pack("<h", int(value * 32767))
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(bytes(data))
    return str(path)


def test_the_desk_reaches_a_film_through_maxcore_mix_effects_colour_titles_and_a_template(installed, tmp_path):
    out = tmp_path / "desk.mp4"
    info = media.finished_film("Reel for my lofi beat tape \"Rainy Desk\"", str(out), width=120, height=214, seconds=8, seed="d", posts=[],
                               mix={"music": -6, "loud": -16, "duck": False, "nonsense": 3, "eq": {"music": {"low": 2, "x": 1}}},
                               effects=[{"name": "whoosh", "at": 1.5}, {"name": "ding", "at": "card", "gain": -3}, {"at": 2}],
                               colour={"saturation": 0, "contrast": 1.2, "bad": "x"},
                               titles=[{"text": "OUT FRIDAY", "start": 1, "end": 3, "y": 0.2}, {"start": 1}])
    assert [effect["name"] for effect in info["effects"]] == ["whoosh", "ding"] and info["meters"]["mix"]["lufs"] == pytest.approx(-16, abs=1.2)
    assert [title["text"] for title in info["timeline"]["titles"]] == ["OUT FRIDAY"] and info["timeline"]["mix"]["music"] == -6
    made = media.finished_film("", str(tmp_path / "tour.mp4"), width=120, height=214, seconds=0, seed="t", posts=[], template="tour",
                               fields={"name": "B-Lawz", "dates": ["June 3  Detroit", "June 5  Chicago"], "out": "/etc/passwd"})
    assert made["template"] == "tour" and [t["text"] for t in made["timeline"]["titles"]] == ["JUNE 3 DETROIT", "JUNE 5 CHICAGO"]
    assert media.faders({"voice": "loud"}) is None and media.sounds([{"name": ""}]) is None and media.knobs({"gain": [1, 2]}) is None
    assert media.drawn({"name": "Bee", "like": "mira", "cut": "curly", "file": "/etc/passwd", "skin": 7}) == {"name": "Bee", "like": "mira", "cut": "curly"}
    assert media.drawn({"nothing": 1}) is True
    found = media.lists()
    assert len(found["templates"]) >= 40 and "whoosh" in found["effects"] and "orbit" in found["moves"]
    seen = media.scopes(str(out), at=2.0, picture=str(tmp_path / "scopes.png"))
    assert seen["levels"]["saturation"] < 10 and (tmp_path / "scopes.png").stat().st_size > 500  # the words on it keep their colour


def test_a_recording_tells_the_film_and_talking_footage_gets_its_first_cut(installed, tmp_path):
    voice = spoken(tmp_path / "voice.wav")
    out = tmp_path / "told.mp4"
    info = media.finished_film("Reel for my beat pack \"Midnight Sleeve\"", str(out), width=120, height=214, seconds=0, seed="v", posts=[],
                               script=["Midnight Sleeve is here.", "Forty new beats.", "Link in bio."], voiceover=voice, template=None)
    assert info is None  # without a length a film is not asked for
    info = media.finished_film("Reel for my beat pack \"Midnight Sleeve\"", str(out), width=120, height=214, seconds=8, seed="v", posts=[],
                               script=["Midnight Sleeve is here.", "Forty new beats.", "Link in bio."], voiceover=voice)
    lines = [caption["text"] for caption in info["captions"]]
    assert info["voice"] is True and any("Midnight" in text for text in lines) and info["meters"]["voice"]["lufs"] is not None
    footage = tmp_path / "take.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x284:r=24:d=5.6", "-i", voice, "-c:v", "libx264",
                    "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(footage)], check=True)
    cut = media.finished_film("", str(tmp_path / "talk.mp4"), width=120, height=214, seconds=0, seed="k", posts=[],
                              talk={"footage": [str(footage), "/nowhere.mp4"], "music": False})
    assert len(cut["talk"]["takes"]) == 3 and cut["talk"]["removed"]["silence"] > 1.5 and cut["seconds"] < 4.6
    assert media.first_cut({"footage": ["/nowhere.mp4"]}) is None and media.finished_film("x", str(tmp_path / "n.mp4"), width=120, height=214, seconds=8, talk={}) is None


def test_a_film_becomes_a_project_for_another_editor_and_a_voice_is_not_built_without_consent(installed, tmp_path):
    import zipfile
    info = media.finished_film("Reel for my lofi beat tape \"Rainy Desk\"", str(tmp_path / "p.mp4"), width=120, height=214, seconds=6, seed="p", posts=[])
    made = media.project(info["timeline"], str(tmp_path / "project"), name="Rainy Desk", archive=str(tmp_path / "project.zip"))
    assert sum(clip["frames"] for clip in made["clips"]) == made["frames"] and {"project.fcpxml", "project.xml", "project.edl"} <= set(made["files"])
    names = zipfile.ZipFile(tmp_path / "project.zip").namelist()
    assert "project.xml" in names and any(name.startswith("clips/") for name in names) and "sound/music.wav" in names
    assert media.project({"video": "x"}, str(tmp_path / "no")) is None
    refused = media.own_voice(str(tmp_path / "voice"), "mine", [{"file": spoken(tmp_path / "a.wav"), "text": "Hello."}] * 25, consent=False)
    assert "consent" in refused["error"] and not (tmp_path / "voice").exists()
    wrong = media.own_voice(str(tmp_path / "voice"), "mine", [{"file": spoken(tmp_path / "a.wav"), "text": "Hello."}] * 25, consent=True)
    assert "consent line" in wrong["error"]


def test_a_mix_film_is_songs_back_to_back_with_their_titles_and_goes_no_way_without_the_model(installed, tmp_path, monkeypatch):
    out = tmp_path / "tape.mp4"
    info = media.mix_tape('A lofi beat tape called "Low Tide" by B-Lawz', str(out), width=320, height=180, minutes=1.0, tracks=2, seed="t")
    found, seconds = streams(out)
    assert info["tape"] and info["name"] == "Low Tide" and info["artist"] == "B-Lawz" and len(info["tracks"]) == 2
    assert (found["video"]["width"], found["video"]["height"]) == (320, 180) and "audio" in found and abs(seconds - info["seconds"]) < 0.1
    assert 50 < info["seconds"] < 80 and info["tracks"][0]["title"] != info["tracks"][1]["title"]
    assert info["tracklist"].splitlines()[0].startswith("00:00 ") and [c["title"] for c in info["chapters"]] == [t["title"] for t in info["tracks"]]
    assert media.mix_tape("", str(tmp_path / "none.mp4")) is None, "nothing to go by"
    monkeypatch.setenv("MAXCORE_STUDIO_DIRECTOR", "off")
    assert media.mix_tape("A lofi beat tape", str(tmp_path / "off.mp4")) is None, "switched off"


def test_notes_become_the_script_and_the_answer_says_what_was_left_out(installed, tmp_path):
    notes = ["We opened in 2019 w/ two rooms", "The live room fits a band of 6", "Open every day, 10-22", "More at https://example.com/studio",
             "Mixing & mastering are done in house", "Parking is behind the building"]
    info = media.finished_film("About our studio", str(tmp_path / "notes.mp4"), width=180, height=320, seconds=9, seed="n", voice=True, notes=notes, posts=[])
    assert info["lines"][0] == "We opened in 2019 with two rooms." and all(line.endswith(".") for line in info["lines"])
    assert info["notes"]["points"] == 5 and info["notes"]["links_left_out"] == 1 and info["notes"]["lines"] == len(info["lines"])
    assert len(info["lines"]) + len(info["notes"]["left_out"]) == 5 and info["voice"]


def test_a_voice_like_the_callers_is_made_only_with_consent_and_a_film_says_what_spoke_it(installed, tmp_path):
    import numpy as np
    import wave
    script = [line.strip() for line in (MODEL.parent.parent / "voice/SCRIPT.txt").read_text(encoding="utf-8").splitlines() if line.strip()][:9]
    parts = []
    for line in script:  # somebody to be like: a built-in voice moved up and slowed
        one = tmp_path / "line.wav"
        assert media.speech(line, str(one), voice="mike", speed=0.92, pitch=2.5)
        with wave.open(str(one)) as w:
            data = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").reshape(-1, w.getnchannels())[:, 0]
            rate = w.getframerate()
        parts += [data, np.zeros(rate // 2, dtype="<i2")]
    me = tmp_path / "me.wav"
    with wave.open(str(me), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(np.concatenate(parts).tobytes())
    assert "consent" in media.voice_like(str(tmp_path / "no"), "mine", str(me), consent=False)["error"]
    made = media.voice_like(str(tmp_path / "like"), "mine", str(me), consent=True)
    assert made["kind"] == "like" and made["base"] in media.VOICES and "not a copy of your voice" in made["says"] and (tmp_path / "like" / "like.json").is_file()
    info = media.finished_film("Promo for my beat pack, 20% off until Friday", str(tmp_path / "like.mp4"), width=180, height=320, seconds=8, seed="l",
                               voice=True, own_voice=str(tmp_path / "like"), posts=[])
    assert info["voice"] and info["voice_like"] == {"name": "mine", "base": made["base"], "says": made["says"]}

