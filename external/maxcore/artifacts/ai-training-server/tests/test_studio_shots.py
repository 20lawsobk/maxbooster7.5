"""One shot of the creative model through MaxCore, further: two who talk, the hour passing, a thing put in and taken out, the caller's
product cut out of its photograph, and the mark that says a machine made the film."""
from pathlib import Path
import shutil
import struct
import zlib

import pytest

from ai_model import studio
from ai_model.studio import engine as engines
from ai_model.studio import media

MODEL = Path(studio.__file__).resolve().parent / "core/model/model.json"
pytestmark = pytest.mark.skipif(not shutil.which("node") or not shutil.which("ffmpeg"), reason="needs node and ffmpeg")


@pytest.fixture
def installed(monkeypatch):
    monkeypatch.setenv("MAXCORE_STUDIO_LOOK", "art")
    monkeypatch.setattr(studio, "_active", MODEL)
    yield
    engines.engine().close() if hasattr(engines.engine(), "close") else None


def png(path, width, height, colour_at):
    """A small PNG written by hand: colour_at(x, y) -> (r, g, b)."""
    rows = b"".join(b"\x00" + bytes(channel for x in range(width) for channel in colour_at(x, y)) for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
    return str(path)


def test_what_a_shot_may_ask_for_is_read_and_nothing_else(tmp_path):
    picture = png(tmp_path / "thing.png", 8, 8, lambda x, y: (200, 200, 200))
    asked = media.one_shot({
        "prompt": "a city street at night", "say": [{"voice": "joe", "text": " Did you hear it? "}, {"text": "Twice."}, {"text": ""}, "no"],
        "presenters": True, "hear": "Night", "hour": "night", "alive": ["water", "fire"], "morph": False, "real": True, "turn": 99,
        "product": {"file": picture, "x": 2, "width": "wide"}, "style_picture": picture, "insert": "a boat"})
    assert asked["say"] == [{"voice": "joe", "text": "Did you hear it?"}, {"text": "Twice."}] and asked["presenters"] is True
    assert asked["hear"] == "night" and asked["hour"] == "night" and asked["alive"] == ["water"]
    assert asked["morph"] is False and asked["real"] is True and asked["turn"] == 6.3
    assert asked["product"] == {"file": picture, "x": 1.0} and asked["style_picture"] == picture and "insert" not in asked
    assert "product" not in media.one_shot({"prompt": "a", "product": {"file": "/nowhere.png"}})
    assert media.one_shot({"prompt": "a", "say": [{"text": "Only one."}]})["say"] == "Only one."
    timeline = {"ask": {"clip": {"kind": "text"}}}
    change = media.one_shot({"change": timeline, "insert": ["a boat", 7, "birds"], "remove": "the clouds", "erase": [0.2, "0.3", 2, 0.9]})
    assert change == {"change": timeline, "insert": ["a boat", "birds"], "remove": ["the clouds"], "erase": [[0.2, 0.3, 1.0, 0.9]]}
    assert media.one_shot({"change": {"ask": {}}, "insert": "a boat"}) is None


def test_two_who_talk_the_hour_passing_a_thing_more_and_less_and_the_mark(installed, tmp_path):
    out = tmp_path / "shot.mp4"
    info = media.finished_film("mountains at sunset, night falls", str(out), width=320, height=180, seconds=6, seed="s", posts=[],
                               clip={"prompt": "mountains at sunset, night falls, crickets",
                                     "say": [{"text": "Is it out yet?"}, {"text": "Friday."}], "presenters": True})
    assert info["clip"]["hour"] == {"from": "dusk", "to": "night"} and info["clip"]["hear"] == "night"
    assert info["voices"] == ["joe", "kathleen"] and len(info["presenters"]) == 2 and info["voice"] is True
    shot = info["timeline"]["video"][0]["source"]
    assert shot["design"]["time"] == "dusk" and shot["later"]["time"] == "night"
    changed = tmp_path / "changed.mp4"
    again = media.finished_film("", str(changed), width=320, height=180, seconds=6, posts=[],
                                clip={"change": info["timeline"], "insert": "birds and a car", "remove": "the clouds"})
    told = again["clip"]["changed"]
    assert told["inserted"] == ["birds"] and "clouds" in told["removed"] and told["not"] == ["cars: not in a place like mountains"]
    assert again["timeline"]["video"][0]["source"]["design"]["without"] == ["clouds"]
    mark = media.mark_check(str(out))
    assert mark["made_by_machine"] is True and mark["picture"]["found"] is True and "machine" in mark["says"]
    assert media.mark_check(str(tmp_path / "nothing.mp4")) == {"error": "That film is not there."}
    lists = media.lists()
    assert "orbit" in lists["clip"]["moves"] and len(lists["clip"]["sounds"]) == 24 and "boat" in lists["clip"]["moving"]
    assert "plant" in lists["clip"]["put_in"]["beside_a_thing"] and "morph" in lists["turns"]


def test_your_product_is_cut_out_and_stands_in_front_and_a_busy_background_is_refused(installed, tmp_path):
    def product(x, y):
        if 100 < x < 200 and 70 < y < 240:
            return (244, 244, 244) if 120 < x < 180 and 130 < y < 170 else (42, 111, 219)
        return (244, 243, 240)

    thing = png(tmp_path / "product.png", 300, 300, product)
    cut = media.cutout(thing, str(tmp_path / "cut.png"))
    assert 0.15 < cut["kept"] < 0.25 and Path(cut["file"]).stat().st_size > 300
    busy = png(tmp_path / "busy.png", 200, 200, lambda x, y: ((x * 37 + y * 91) % 256, (x * 53) % 256, (y * 71) % 256))
    assert "not plain enough" in media.cutout(busy, str(tmp_path / "no.png"))["error"]
    out = tmp_path / "with.mp4"
    info = media.finished_film("the ocean in the afternoon", str(out), width=320, height=180, seconds=4, seed="p", posts=[],
                               clip={"prompt": "the ocean in the afternoon, static tripod shot", "product": {"file": thing}})
    assert 0.15 < info["product"]["kept"] < 0.25 and info["timeline"]["ask"]["product"]["file"] == thing
