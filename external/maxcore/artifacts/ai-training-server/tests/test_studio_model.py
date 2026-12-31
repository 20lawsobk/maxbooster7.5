"""The trained creative model: does its work, says no, and never takes the service down."""
import json
import os
from pathlib import Path
import shutil
import threading
import time

import numpy as np
import pytest

from ai_model import studio
from ai_model.studio import engine as engines, media
from ai_model.studio.engine import Engine, NotCopy, StudioUnavailable
from ai_model.studio.model import StudioModel, current, makes, set_current, studio_of

pytestmark = pytest.mark.skipif(not engines.node_binary(), reason="Node.js runs the creative model")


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


def test_it_is_a_trained_model_and_passes_its_practical_exam(model):
    assert model.parameters > 1_000_000
    assert model.status()["trained_checkpoint_loaded"] is True
    assert model.check()["passed"] is True


@pytest.mark.parametrize("idea, name", [
    ("Midnight Sleeve", "Midnight Sleeve"),
    ('Create an engaging post about my new single "Night Drive"', "Night Drive"),
    ("my trap album Detroit Nights, out Friday", "Detroit Nights"),
])
def test_copy_names_the_song_and_keeps_the_customers_facts(model, idea, name):
    made = model.write_script(idea=idea, tone="hype", goal="awareness", seed=4)
    text = f"{made['hook']} {made['body']} {made['cta']}"
    assert name in text
    if "Friday" in idea:
        assert "out Friday" in text
    assert "{" not in text and "<" not in text


def test_copy_never_invents_dates_numbers_offers_or_links(model):
    import re
    for seed in range(25):
        made = model.write_script(idea="Low Tide", tone=("hype", "calm", "funny", "", "professional")[seed % 5],
                                  goal=("awareness", "sales", "engagement")[seed % 3], seed=seed)
        text = " ".join((made["hook"], made["body"], made["cta"]))
        assert not re.search(r"\d|%|\$|\blink\b|\bout now\b|\bfree\b|(?:mon|tues|wednes|thurs|fri|satur|sun)day\b", text, re.I), text


@pytest.mark.parametrize("idea, goal", [
    ("How do I upload a song?", ""),
    ("I can't log in to my account", ""),
    ("Quarterly numbers", "Complete this assigned finance task. Return the work product"),
    ("Your payout arrives in two weeks", "answer a help desk question"),
])
def test_a_question_or_a_task_is_not_answered_with_an_advert(model, idea, goal):
    with pytest.raises(NotCopy):
        model.write_script(idea=idea, goal=goal)


def test_the_same_seed_gives_the_same_text_and_another_variant_another(model):
    first = model.write_script(idea="Low Tide", seed=9)
    assert first == model.write_script(idea="Low Tide", seed=9)
    assert any(first != model.write_script(idea="Low Tide", seed=9, variant=n) for n in (1, 2, 3))


def test_a_dead_process_is_replaced(model):
    pool = Engine(2)
    try:
        assert pool.ask("hello", model.path, timeout=20)["layers"] == 3
        pool._free[0].child.kill()
        pool._free[0].child.wait()
        assert pool.ask("hello", model.path, timeout=20)["layers"] == 3
    finally:
        pool.close()


def test_a_process_that_hangs_is_given_up_in_time_and_replaced(model, tmp_path):
    pool = Engine(2)
    try:
        started = time.monotonic()
        with pytest.raises(StudioUnavailable):
            pool.ask("song", model.path, timeout=0.05, genre="trap", seconds=200, seed=1, out=str(tmp_path / "s"))
        assert time.monotonic() - started < 8
        assert pool.ask("hello", model.path, timeout=20)["layers"] == 3
        assert pool.status()["working"] == 0
    finally:
        pool.close()


def test_long_work_never_takes_the_last_process_from_texts(model, tmp_path):
    pool = Engine(2)
    try:
        slow = threading.Thread(target=lambda: pool.ask(
            "song", model.path, timeout=60, genre="house", seconds=120, seed=1, out=str(tmp_path / "s")))
        slow.start()
        time.sleep(0.3)
        with pytest.raises(StudioUnavailable):
            pool.ask("song", model.path, timeout=60, patience=0.1, genre="house", seconds=5, seed=2, out=str(tmp_path / "t"))
        assert pool.ask("script", model.path, timeout=20, idea="Low Tide", seed=1)["hook"]
        slow.join(60)
    finally:
        pool.close()


def test_a_missing_program_is_reported_and_not_started_over_and_over(model, monkeypatch):
    monkeypatch.setattr(engines, "node_binary", lambda: None)
    pool = Engine(2)
    for _ in range(4):
        with pytest.raises(StudioUnavailable):
            pool.ask("hello", model.path, timeout=1)
    assert pool._pause_until > time.monotonic()
    assert pool.status()["working"] == 0


def test_nothing_is_used_before_the_server_installs_it():
    assert studio.active() is None and current() is None and not makes("image")
    assert media.background("a city", 64, 64) is None
    assert media.track("j", 120, "C minor", 4, "trap", "", 44100) is None


def test_pictures_have_the_size_asked_for_and_show_the_subject(installed):
    pixels, info = media.background("rainy city at night", 320, 180, seed=1)
    assert pixels.shape == (180, 320, 3) and pixels.dtype == np.uint8 and pixels.std() > 5
    assert info["scene"] == "city" and info["matched"] is True
    again, _ = media.background("rainy city at night", 320, 180, seed=1)
    assert np.array_equal(pixels, again)


def test_songs_have_the_exact_length_key_and_tempo(installed):
    samples, info = media.track("job", 140, "C# minor", 7.5, "trap", "dark", 48000)
    assert samples.shape == (int(7.5 * 48000) * 2,) and samples.dtype == np.float32
    assert 0.5 < np.abs(samples).max() <= 1 and np.isfinite(samples).all()
    assert (info["bpm"], info["key"], info["style"]) == (140, "C# minor", "trap")
    assert media.composition("job") == info


@pytest.mark.parametrize("genre, mood, instrument", [("opera", "", "ensemble"), ("trap", "with a violin", "ensemble"), ("trap", "", "piano")])
def test_what_it_has_not_learned_is_left_to_the_synthesizer(installed, genre, mood, instrument):
    assert media.track("job", 100, "C minor", 3, genre, mood, 44100, instrument=instrument) is None


def test_stems_are_the_parts_of_the_song_itself(installed, tmp_path):
    import wave
    import numpy as np
    samples, made = media.track("stems-1", 124, "G minor", 8, "house", "", 48000)
    files = media.stems(made, tmp_path, "audio_1", 8, 48000)
    assert set(files) == {"drums", "bass", "melody"}
    parts = {}
    for name, file in files.items():
        with wave.open(str(file)) as wav:
            assert (wav.getframerate(), wav.getnchannels(), wav.getnframes()) == (48000, 2, 8 * 48000)
            parts[name] = np.frombuffer(wav.readframes(wav.getnframes()), "<i2").astype(np.float64) / 32767
        assert np.abs(parts[name]).max() > 0.02, name
    # Played together they are the song again.
    assert np.corrcoef(sum(parts.values()), samples)[0, 1] > 0.9
    # A song from elsewhere has no parts to play; its mix is split the older way.
    assert media.stems(None, tmp_path, "audio_2", 8, 48000) is None


def test_a_platform_with_little_room_gets_a_short_text(model):
    for seed in range(8):
        made = model.write_script(idea="Low Tide", platform="snapchat", tone="warm", goal="streams", length="long", seed=seed)
        assert len("\n\n".join((made["hook"], made["body"], made["cta"]))) <= 250
    assert model.write_script(idea="Low Tide", platform="linkedin", goal="sales", seed=1)["group"] == "pro"


def test_nobody_is_told_to_play_what_is_not_out_yet(model):
    import re
    for seed in range(12):
        made = model.write_script(idea="My new single Night Drive drops Friday", platform="tiktok", tone="hype", goal="streams", seed=seed)
        text = " ".join((made["hook"], made["body"], made["cta"]))
        assert "Friday" in text
        assert not re.search(r"\b(?:is here|is live|out now|right now|today|tonight)\b", text, re.I), text


def test_a_campaign_post_knows_its_stage_and_never_repeats_an_earlier_one(model):
    import re
    plan = (("announce", "", -35), ("tease", "announce", -33), ("countdown", "follow", -7), ("release", "countdown", 0),
            ("release", "release", 0), ("thanks", "release", 2), ("discover", "discuss", 18))
    written, said = [], set()
    for at, (stage, after, day) in enumerate(plan):
        made = model.write_script(idea="Release: Low Tide. Genre: soul.", platform="instagram", tone="warm", seed=at,
                                  stage=stage, after=after, day=day, release="2027-03-05", avoid="\n".join(written))
        text = " ".join((made["hook"], made["body"], made["cta"]))
        assert made["stage"] == stage and "Low Tide" in text, text
        if day < 0:
            # Nobody can play it before release day.
            assert not re.search(r"\b(?:is out|out now|out today|is here|right now|play it now|stream it)\b", text, re.I), text
        if stage == "announce":
            assert "Out March 5." in text
        if stage == "countdown":
            assert "One week to go." in text
        if stage == "release":
            assert re.search(r"\bout\b|\btoday\b|\bhere\b", text, re.I), text
        # Not one sentence of four words or more comes back, the name aside.
        grams = {" ".join(w[i:i + 4]) for w in [re.findall(r"[a-z']+", text.replace("Low Tide", "T").lower())] for i in range(len(w) - 3)}
        assert not grams & said, (text, grams & said)
        said |= grams
        written.append(text)


def test_one_part_of_a_song_is_not_the_whole_song(installed):
    whole, _ = media.track("job", 100, "A minor", 6, "pop", "", 44100)
    drums, _ = media.track("job", 100, "A minor", 6, "pop", "drums part that fits", 44100)
    assert not np.array_equal(whole, drums)


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg packs the film")
def test_a_moving_scene_has_every_frame(installed, tmp_path):
    out = tmp_path / "scene.mp4"
    info = media.moving_scene("ocean at dusk", 1.0, 160, 96, 8, str(out), index=1, count=3, seed=4)
    assert info["frames"] == 8 and out.stat().st_size > 500


def test_covers_and_posters_come_from_the_model(installed, tmp_path, monkeypatch):
    from ai_model.image import image_engine as images
    monkeypatch.setattr(images, "_UPLOADS_DIR", tmp_path)
    maker = images.ImageEngine()
    poster = maker.render(images.ImageRequest(prompt="Low Tide", headline="Low Tide", width=320, height=320, seed=3))
    cover = maker.render(images.ImageRequest(prompt="Low Tide", width=320, height=320, suppress_text=True))
    assert poster.success and cover.success
    assert poster.renderer == cover.renderer == "maxcore-studio-picture-v1"
    long_line = maker.render(images.ImageRequest(prompt="x", headline="Twelve dark loops for late nights and long drives home, ready for you", width=320, height=320))
    assert long_line.success


def test_the_serving_slot_hands_it_to_every_writer(model):
    from ai_model.generation.live_serving import LiveModelUnavailable, LiveServingModel
    slot = LiveServingModel()
    assert studio_of(slot) is None
    slot.install_operational(model, model.status(), trained=True)
    assert studio_of(slot) is slot
    assert slot.status()["trained_checkpoint_loaded"] is True
    with slot.pin(model.checkpoint_sha256):
        assert "scene" in slot.generate("<PLATFORM_TIKTOK> Generate thumbnail spec for: Night Drive", seed=1)
    with pytest.raises(LiveModelUnavailable):
        with slot.pin("0" * 64):
            pass


def test_a_render_process_inherits_the_version_in_use(installed):
    assert os.environ[studio.ACTIVE_FILE] == str(installed.path)
    studio._active = None
    assert studio.active() == installed.path


def test_the_switch_turns_it_off(installed, monkeypatch):
    studio._active = None
    monkeypatch.setenv("MAXCORE_STUDIO", "off")
    assert studio.wanted() is False and studio.active() is None


LYRICS = ("[Hook]\nMidnight on the sleeve and the city is mine\nTurn it up loud let the low end shine\n\n"
          "[Verse 1]\nI was up late with the drums in my head\nEvery line that I wrote was a thing that I said")


def test_a_song_is_sung_when_words_come_with_the_job_and_only_then(installed, tmp_path):
    media.words_for("sung-1", lyrics=LYRICS, voice="", flow="")
    samples, made = media.track("sung-1", 110, "A minor", 30, "pop", "happy", 44100)
    assert samples.size == 30 * 44100 * 2 and float(abs(samples).max()) <= 1
    assert made["voice"] in media.VOICES and made["lrc"].startswith("[00:")
    assert [line["text"] for line in made["lines"]][0] in LYRICS and all(line["start"] < 30 for line in made["lines"])
    assert made["lyrics"] == LYRICS.strip()
    files = media.stems(made, tmp_path, "sung", 30, 44100)
    assert set(files) == {"drums", "bass", "melody", "vocals"} and all(path.stat().st_size > 1000 for path in files.values())
    # The words were for that job alone: the next song has no voice, and neither has a single instrument.
    _, plain = media.track("sung-1", 110, "A minor", 12, "pop", "happy", 44100)
    assert "lines" not in plain
    media.words_for("sung-2", vocals=True)
    _, own = media.track("sung-2", 140, "C minor", 24, "trap", "dark", 44100)
    assert own["lines"] and own["lyrics"]
    media.words_for("sung-3", lyrics=LYRICS)
    _, drums = media.track("sung-3", 140, "C minor", 12, "trap", "dark", 44100, instrument="drums")
    assert "lines" not in drums
