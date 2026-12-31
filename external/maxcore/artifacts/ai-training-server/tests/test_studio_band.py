"""The band of the creative model through MaxCore: styles and instruments by name, bars that are not four-four, a desk, a persona,
every stem by itself, and a recording of the caller's own listened to and made again."""
from pathlib import Path
import shutil
import wave

import numpy as np
import pytest

from ai_model import studio
from ai_model.studio import engine as engines, media
from ai_model.studio.model import StudioModel, set_current

pytestmark = pytest.mark.skipif(not engines.node_binary() or not shutil.which("ffmpeg"), reason="Node.js runs the creative model")


@pytest.fixture(scope="module")
def model():
    return StudioModel(studio.SHIPPED)


@pytest.fixture
def installed(model, monkeypatch):
    monkeypatch.setenv("MAXCORE_STUDIO", "on")
    studio.install(model.path)
    set_current(model)
    yield model
    set_current(None)
    studio.uninstall()


def as_wav(samples, rate, path):
    with wave.open(str(path), "wb") as out:
        out.setnchannels(2)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes((np.clip(samples, -1, 1) * 32767).round().astype("<i2").tobytes())
    return str(path)


def frames(path):
    with wave.open(str(path)) as wav:
        return wav.getnframes() / wav.getframerate()


def test_styles_that_stand_on_a_taught_one_and_instruments_by_their_names(installed):
    samples, info = media.track("jazz-1", 120, "D minor", 8, "jazz", "", 44100)
    assert info["style"] == "jazz" and samples.size == 8 * 44100 * 2 and float(np.abs(samples).max()) > 0.3
    _, piano = media.track("piano-1", 100, "C minor", 8, "trap", "with a piano and an upright bass", 44100)
    assert piano["instruments"] == {"keys": "piano", "bass": "upright"}
    lists = media.song_lists()
    assert {"jazz", "rock", "country", "reggae", "trap"} <= set(lists["styles"]) and "3/4" in lists["metres"] and "piano" in lists["instruments"]
    assert len(lists["stems"]) == 13


def test_the_recorded_band_plays_where_it_has_the_instrument_and_the_synthesizer_when_asked(installed):
    samples, jazz = media.track("band-1", 120, "D minor", 8, "jazz", "", 44100)
    assert jazz["band"] == "recorded" and {"doublebass", "uprightpiano", "kit"} <= set(jazz["recorded"])
    media.words_for("band-1", extras={"band": "synth"})
    other, synth = media.track("band-1", 120, "D minor", 8, "jazz", "", 44100)
    assert synth["band"] == "synth" and synth["recorded"] == [] and other.size == samples.size
    # the same song, played by others
    assert synth["chords"] == jazz["chords"] and float(np.abs(samples - other).mean()) > 0.005
    lists = media.song_lists()
    assert lists["band"] == ["recorded", "synth"] and lists["recorded"]["kit"]["licence"] == "CC0 1.0" and len(lists["recorded"]) == 9
    assert {"harp", "uprightpiano", "sections", "trumpet"} <= set(lists["instruments"])
    # the five kinds the stores list that had no style: by their own names and by the store's
    assert {"children", "christmas", "jpop", "kpop", "worldmusic"} <= set(lists["styles"]) and len(lists["styles"]) == 45
    for genre, style in (("k-pop", "kpop"), ("holiday", "christmas"), ("world", "worldmusic"), ("children's music", "children"), ("anime", "jpop")):
        _, made = media.track("band-" + style, 110, "A minor", 6, genre, "", 44100)
        assert made["style"] == style, genre
    # a word that is also an instrument does not take the style from the one that is named
    _, trap = media.track("band-trap", 140, "A minor", 6, "", "a trap beat with a piano", 44100)
    assert trap["style"] == "trap" and trap["instruments"] == {"keys": "piano"}


def test_sounds_of_your_own_are_played_by_the_band(installed, tmp_path):
    rate = 44100
    t = np.arange(int(0.4 * rate)) / rate
    kick = np.sin(2 * np.pi * np.cumsum(45 + 120 * np.exp(-t * 30)) / rate) * np.exp(-t * 9) * 0.7
    t = np.arange(int(1.2 * rate)) / rate
    note = (np.sin(2 * np.pi * 110 * t) + 0.4 * np.sin(2 * np.pi * 220 * t)) * np.exp(-2 * t) * 0.5
    kick_file = as_wav(np.repeat(np.concatenate([np.zeros(4000), kick]), 2), rate, tmp_path / "kick.wav")
    bass_file = as_wav(np.repeat(np.concatenate([np.zeros(4000), note]), 2), rate, tmp_path / "bass.wav")
    media.words_for("own-1", extras={"own": {"kick": {"file": kick_file}, "bass": {"file": bass_file}}})
    samples, made = media.track("own-1", 140, "A minor", 8, "trap", "", 44100)
    assert sorted(made["own"]) == ["bass", "kick"] and samples.size == 8 * 44100 * 2
    _, plain = media.track("own-1", 140, "A minor", 8, "trap", "", 44100)
    assert "own" not in plain
    assert {"kick", "snare", "hat", "bass", "keys", "lead", "pad"} <= set(media.song_lists()["own"])
    # a sound that cannot be played is said, not passed over
    media.words_for("own-2", extras={"own": {"tuba": {"file": kick_file}}})
    assert media.track("own-2", 140, "A minor", 8, "trap", "", 44100) is None
    media.words_for("own-3", extras={"own": {"kick": {"file": str(tmp_path / "nothing.wav")}}})
    assert media.track("own-3", 140, "A minor", 8, "trap", "", 44100) is None


def test_a_song_takes_a_bar_a_desk_and_a_persona_and_gives_every_stem(installed, tmp_path):
    media.words_for("waltz-1", extras={"metre": "3/4", "instruments": {"keys": "piano"}})
    samples, waltz = media.track("waltz-1", 96, "A minor", 12, "pop", "", 44100)
    assert waltz["metre"] == "3/4" and waltz["instruments"] == {"keys": "piano"} and samples.size == 12 * 44100 * 2
    # what was said for one job is not there for the next
    _, plain = media.track("waltz-1", 96, "A minor", 8, "pop", "", 44100)
    assert "metre" not in plain
    persona = {"name": "Night Shift", "voice": "kathleen", "flow": "sing", "desk": {"vocals": {"reverb": 0.3}}}
    media.words_for("desk-1", extras={"desk": {"bass": {"gain": -6}, "master": {"loud": -16}}, "persona": persona})
    samples, made = media.track("desk-1", 110, "A minor", 16, "pop", "happy", 44100)
    assert made["persona"] == "Night Shift" and made["voice"] == "kathleen" and made["lines"] and made["desk"] is True
    files = media.stems(made, tmp_path, "fine", 16, 44100, fine=True)
    assert {"kick", "bass", "vocals"} <= set(files) and len(files) >= 8
    assert all(abs(frames(path) - 16) < 0.01 for path in files.values())
    parts = media.stems(made, tmp_path, "old", 16, 44100)
    assert set(parts) == {"drums", "bass", "melody", "vocals"}
    # a desk the model cannot read is said, not played
    media.words_for("desk-2", extras={"desk": {"triangle": {"gain": 3}}})
    assert media.track("desk-2", 110, "A minor", 8, "pop", "", 44100) is None


def test_a_recording_is_listened_to_covered_accompanied_continued_taken_apart_and_profiled(installed, tmp_path):
    samples, song = media.track("rec-1", 112, "A minor", 32, "pop", "", 44100)
    rec = as_wav(samples.reshape(-1, 2), 44100, tmp_path / "mine.wav")
    told = media.chords(rec)
    assert abs(told["bpm"] - 112) < 0.5 and told["key"] == "A minor" and told["bars"] >= 12 and told["chords"][0]["bar"] == 1
    heard = [c["name"] for c in told["chords"]]
    assert sum(name in song["chords"] for name in heard) >= len(heard) * 0.8
    cover = media.cover(rec, str(tmp_path / "cover.wav"), genre="reggae", seed=1)
    assert cover["style"] == "reggae" and abs(cover["bpm"] - 112) < 0.5 and frames(tmp_path / "cover.wav") > 25
    with_band = media.band(rec, str(tmp_path / "band.wav"), band_out=str(tmp_path / "alone.wav"), parts=["drums", "bass"], seed=1)
    assert with_band["parts"] == ["drums", "bass"] and abs(frames(tmp_path / "band.wav") - 32) < 0.05 and (tmp_path / "alone.wav").is_file()
    more = media.play_on(rec, str(tmp_path / "on.wav"), seconds=12, seed=1)
    assert more["added"] > 6 and abs(frames(tmp_path / "on.wav") - more["seconds"]) < 0.05 and more["joined_at"] < 32
    parts = media.apart(rec, str(tmp_path / "apart"))
    assert sorted(Path(file).name for file in parts["files"]) == ["bass.wav", "drums.wav", "middle.wav", "rest.wav"]
    profile = media.sound_profile([rec])
    assert profile["profile"]["songs"] == 1 and profile["profile"]["keys"][0]["name"] == "A" and len(profile["traits"]) == 1
    # your sound leads the chords of a new song; what the caller says about a recording is taken as said
    media.words_for("led-1", extras={"profile": profile["profile"]})
    _, led = media.track("led-1", 112, "A minor", 10, "pop", "", 44100)
    assert led["led"].get("chords") and [c.rstrip("79") for c in led["chords"][:len(led["led"]["chords"])]] == led["led"]["chords"]
    said = media.chords(rec, recording={"bpm": 100, "key": "E minor", "first_bar": 1.0})
    assert said["bpm"] == 100 and said["key"] == "E minor" and said["first"] == 1.0
    # what cannot be done is said
    assert "error" in media.chords(str(tmp_path / "nothing.wav"))
    assert "genre" in media.cover(rec, str(tmp_path / "no.wav"), genre="opera")["error"]
