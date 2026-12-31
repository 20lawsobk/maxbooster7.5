"""Free stock for films: what gets in, what stays out, that awareness leads it, and that a film shows it with its credit."""
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from ai_model import studio
from ai_model.studio import engine as engines, media, stock
from ai_model.studio.stock import Refused

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")


@pytest.fixture(scope="module")
def files(tmp_path_factory):
    """A photograph larger than a film needs, a clip with sound that is too long, and a short sound."""
    at = tmp_path_factory.mktemp("made")
    run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)
    run("-f", "lavfi", "-i", "gradients=s=3840x2160:c0=0x1060a0:c1=0x80d0ff", "-frames:v", "1", "-metadata", "comment=taken at home", str(at / "sea.jpg"))
    run("-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=4:d=22", "-f", "lavfi", "-i", "sine=f=440:d=22", "-c:v", "libvpx", "-b:v", "400k", "-deadline", "realtime", "-cpu-used", "8",
        "-c:a", "libvorbis", "-shortest", str(at / "road.webm"))
    run("-f", "lavfi", "-i", "sine=f=330:d=2", "-c:a", "libmp3lame", str(at / "rain.mp3"))
    return {name: (at / name).read_bytes() for name in ("sea.jpg", "road.webm", "rain.mp3")}


def catalogue(files, calls):
    """A stand-in for the two catalogues: what they answer, and the files behind their links."""
    pictures = [
        {"id": "a1", "title": "Ocean waves at dusk", "creator": "Sam Shore", "license": "cc0", "url": "https://files.example/sea-a1.jpg",
         "foreign_landing_url": "https://photos.example/a1", "width": 3840, "height": 2160, "source": "flickr", "filetype": "jpg",
         "tags": [{"name": "ocean"}, {"name": "body of water"}]},
        {"id": "a2", "title": "Ocean, shared alike", "creator": "X", "license": "by-sa", "url": "https://files.example/sea-a2.jpg",
         "foreign_landing_url": "https://photos.example/a2", "width": 3000, "height": 2000, "source": "flickr", "filetype": "jpg", "tags": []},
        {"id": "a3", "title": "Sea", "creator": "Y", "license": "cc0", "url": "https://files.example/sea-a3.jpg",
         "foreign_landing_url": "https://photos.example/a3", "width": 3000, "height": 2000, "source": "flickr", "filetype": "jpg",
         "tags": [{"name": "ocean"}, {"name": "woman"}]},
        {"id": "a4", "title": "Ocean with no page", "creator": "Z", "license": "cc0", "url": "https://files.example/sea-a4.jpg",
         "foreign_landing_url": "", "width": 3000, "height": 2000, "source": "flickr", "filetype": "jpg", "tags": []},
        {"id": "a5", "title": "Ocean, tiny", "creator": "Z", "license": "cc0", "url": "https://files.example/sea-a5.jpg",
         "foreign_landing_url": "https://photos.example/a5", "width": 320, "height": 200, "source": "flickr", "filetype": "jpg", "tags": []},
        {"id": "a6", "title": "The ocean from orbit", "creator": "NASA", "license": "pdm", "url": "https://files.example/sea-a6.jpg",
         "foreign_landing_url": "https://photos.example/a6", "width": 4096, "height": 4096, "source": "nasa", "filetype": "jpg", "tags": [{"name": "ocean"}]},
        {"id": "a7", "title": "Ocean, grown-ups only", "creator": "Q", "license": "cc0", "url": "https://files.example/sea-a7.jpg", "mature": True,
         "foreign_landing_url": "https://photos.example/a7", "width": 3000, "height": 2000, "source": "flickr", "filetype": "jpg", "tags": []},
        {"id": "a8", "title": "Ocean that is a web page", "creator": "Q", "license": "cc0", "url": "https://files.example/page-a8.jpg",
         "foreign_landing_url": "https://photos.example/a8", "width": 3000, "height": 2000, "source": "flickr", "filetype": "jpg", "tags": []},
    ]
    clips = {"query": {"pages": {
        "11": {"pageid": 11, "title": "File:Coast road from a car.webm", "imageinfo": [{
            "url": "https://files.example/road-11.webm", "descriptionurl": "https://commons.example/wiki/File:Coast_road.webm", "size": 900000,
            "width": 1920, "height": 1080, "duration": 22.0, "mime": "video/webm",
            "extmetadata": {"LicenseShortName": {"value": "CC0"}, "Artist": {"value": "<a href='x'>Rio Lane</a>"},
                            "ImageDescription": {"value": "A coast road in the rain"}, "Categories": {"value": "Roads|Videos of roads"}}}]},
        "12": {"pageid": 12, "title": "File:Road, attribution.webm", "imageinfo": [{
            "url": "https://files.example/road-12.webm", "descriptionurl": "https://commons.example/wiki/File:Road2.webm", "size": 900000,
            "mime": "video/webm", "extmetadata": {"LicenseShortName": {"value": "CC BY-SA 4.0"}}}]},
        "13": {"pageid": 13, "title": "File:Road.webm", "imageinfo": [{
            "url": "https://files.example/road-13.webm", "descriptionurl": "https://commons.example/wiki/File:Road3.webm", "size": 900000,
            "mime": "video/webm", "extmetadata": {"LicenseShortName": {"value": "Public domain"},
                                                  "ImageDescription": {"value": "A man walks along the road"}}}]},
        "14": {"pageid": 14, "title": "File:Road map.pdf", "imageinfo": [{
            "url": "https://files.example/road-14.pdf", "descriptionurl": "https://commons.example/wiki/File:Map.pdf", "size": 1000,
            "mime": "application/pdf", "extmetadata": {"LicenseShortName": {"value": "CC0"}}}]},
    }}}
    sounds = [{"id": "s1", "title": "Rain on a roof", "creator": "Lee", "license": "cc0", "url": "https://files.example/rain-s1.mp3",
               "foreign_landing_url": "https://sounds.example/s1", "duration": 2000, "source": "freesound", "filetype": "mp3", "tags": [{"name": "rain"}]}]

    def get(url, *, most, seconds=45):
        calls.append(url)
        if url.startswith(stock.OPENVERSE + "/images/"):
            if "q=rain" in url:
                return json.dumps({"results": [{**pictures[0], "id": "r1", "title": "Rain on glass", "tags": [{"name": "rain"}]},
                                               {**pictures[5], "id": "r2", "title": "Rain clouds from orbit", "tags": [{"name": "rain"}]}]}).encode()
            return json.dumps({"results": pictures}).encode()
        if url.startswith(stock.OPENVERSE + "/audio/"):
            return json.dumps({"results": sounds}).encode()
        if url.startswith(stock.COMMONS):
            return json.dumps(clips).encode()
        if "page-" in url:
            return b"<!doctype html><html>Sign in to see this picture</html>" + b" " * 3000
        name = "sea.jpg" if "sea-" in url else "road.webm" if "road-" in url else "rain.mp3"
        return files[name]
    return get


def probe(path):
    told = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration:format_tags",
                                      "-of", "json", str(path)], capture_output=True, text=True, check=True).stdout)
    return told["streams"], float(told["format"].get("duration") or 0), told["format"].get("tags") or {}


def test_only_free_works_that_name_nobody_are_offered(files):
    calls = []
    get = catalogue(files, calls)
    rows = stock.search("ocean", "picture", get=get)
    assert [row["title"] for row in rows] == ["Ocean waves at dusk", "The ocean from orbit", "Ocean that is a web page"]
    assert [row["licence"] for row in rows][:2] == ["CC0 1.0", "Public domain"] and "license=cc0%2Cpdm" in calls[0]
    assert all(row["page"].startswith("https://") and row["words"] == "ocean" for row in rows)
    # Clips: only where the file's own licence is free, and a description that names a person keeps it out.
    assert [row["title"] for row in stock.search("coast road", "clip", get=get)] == ["Coast road from a car"]
    assert stock.search("rain", "sound", get=get)[0]["seconds"] == 2.0
    # Nobody can ask the stock for people, and nothing is asked of a catalogue for that.
    asked = len(calls)
    assert stock.search("a woman on the beach", get=get) == [] and stock.search("portrait", get=get) == [] and len(calls) == asked
    assert stock.people("Body of water at dusk") is False and stock.people("record player") is False and stock.people("the crowd at a show") is True
    with pytest.raises(Refused):
        stock.search("ocean", "painting", get=get)


def test_a_work_is_taken_once_in_the_form_a_film_reads_with_its_credit(files, tmp_path):
    calls = []
    get = catalogue(files, calls)
    rows = stock.search("ocean", get=get)
    item = stock.take(rows[0], get=get, where=tmp_path)
    kept = tmp_path / "picture" / item["file"]
    streams, _, tags = probe(kept)
    assert item["file"].endswith(".jpg") and max(streams[0]["width"], streams[0]["height"]) == 2560 and (item["width"], item["height"]) == (2560, 1440)
    assert "comment" not in {key.lower() for key in tags}, "what the file was written with is not kept"
    assert stock.credit(item) == "Ocean waves at dusk by Sam Shore (CC0 1.0), https://photos.example/a1"
    fetched = len(calls)
    assert stock.take(rows[0], get=get, where=tmp_path)["file"] == item["file"] and len(calls) == fetched, "the same work is not fetched twice"
    # A web page behind the link is not a picture, and bytes that only begin like one are not either.
    with pytest.raises(Refused):
        stock.take(rows[2], get=get, where=tmp_path)
    with pytest.raises(Refused):
        stock.take(rows[1], get=lambda url, **_: b"\xff\xd8\xff" + b"not a picture at all" * 400, where=tmp_path)
    assert [one["id"] for one in stock.items("picture", tmp_path)] == [item["id"]]
    # A clip is kept without its sound, no longer than b-roll needs and no larger.
    clip = stock.take(stock.search("coast road", "clip", get=get)[0], get=get, where=tmp_path)
    streams, seconds, _ = probe(tmp_path / "clip" / clip["file"])
    assert [one["codec_type"] for one in streams] == ["video"] and 19.5 < seconds <= 20.1 and (streams[0]["width"], streams[0]["height"]) == (1280, 720)
    assert clip["creator"] == "Rio Lane" and clip["licence"] == "CC0 1.0"
    sound = stock.take(stock.search("rain", "sound", get=get)[0], get=get, where=tmp_path)
    assert sound["file"].endswith(".mp3") and sound["seconds"] == pytest.approx(2.0, abs=0.2)
    assert stock.status(tmp_path)["kinds"] == {"picture": 1, "clip": 1, "sound": 1}
    # A full stock lets go of what came first.
    second = stock.take(rows[1], get=get, where=tmp_path, limit_mb=0)
    assert [one["id"] for one in stock.items("", tmp_path)] == [second["id"]] and not kept.exists()


def test_awareness_says_what_is_wanted_and_the_stock_is_filled_ahead(files, tmp_path):
    calls = []
    get = catalogue(files, calls)
    posts = [{"text": "late night drive with the windows down", "platform": "tiktok"}, {"text": "ocean sunsets are undefeated"},
             {"text": "POV: the ocean at 6am"}, {"text": "ocean ocean ocean"}, {"text": "rainy day playlist"}, {"text": "one post about a lake"},
             {"text": "this rain is unreal", "author": "ocean_fan_22"}]
    assert stock.wanted_now(posts) == [{"subject": "ocean", "posts": 3}, {"subject": "rain", "posts": 2}]
    assert stock.wanted_now([]) == [] and stock.subjects_in("A night drive along the coast in the rain") == ["city at night", "beach", "rain"]
    told = stock.lead(posts, get=get, where=tmp_path, per=2)
    assert [want["subject"] for want in told["wanted"]] == ["ocean", "rain"]
    assert {(one["subject"], one["licence"]) for one in told["added"]} == {("ocean", "CC0 1.0"), ("ocean", "Public domain"), ("rain", "CC0 1.0"), ("rain", "Public domain")}
    kept = json.dumps(stock.items("", tmp_path))
    assert "undefeated" not in kept and "POV" not in kept and "ocean_fan_22" not in kept, "nothing of a post is kept"
    before = len(calls)
    assert stock.lead(posts, get=get, where=tmp_path, per=2)["added"] == [] and len(calls) == before, "what is here is not looked for again"
    # What is here is found without the network, the best fit first.
    assert [one["title"] for one in stock.find("the ocean at dusk", get=None, where=tmp_path, fetch=False)] == ["Ocean waves at dusk"]
    assert stock.find("a violin", get=None, where=tmp_path, fetch=False) == []


@pytest.mark.skipif(not shutil.which("node"), reason="needs node")
def test_a_film_that_asks_for_stock_shows_it_between_its_own_pictures_and_says_whose_it_is(files, tmp_path, monkeypatch):
    monkeypatch.setenv("MAXCORE_STUDIO_LOOK", "art")
    monkeypatch.setenv("MAXCORE_CAMERA_SUPPLY_DIR", str(tmp_path / "supply"))
    monkeypatch.setattr(studio, "_active", Path(studio.__file__).resolve().parent / "core/model/model.json")
    monkeypatch.setattr(stock, "_get", catalogue(files, []))
    try:
        out = tmp_path / "film.mp4"
        info = media.finished_film('Promo for my lofi tape "Low Tide": the ocean after dark, out Friday', str(out), width=180, height=320, seconds=10,
                                   seed="s", posts=[], stock={"clips": True, "most": 3})
        assert info["stock"]["asked"] == ["ocean", "city at night"]
        assert info["shots"].count("stock") >= 2 and info["shots"][0] != "stock", "the film opens on its own picture"
        assert len(info["stock"]["used"]) == info["shots"].count("stock") and {one["kind"] for one in info["stock"]["used"]} == {"picture", "clip"}
        assert all(one["licence"] in ("CC0 1.0", "Public domain") and one["page"].startswith("https://") for one in info["stock"]["used"])
        assert "Coast road from a car by Rio Lane (CC0 1.0), https://commons.example/wiki/File:Coast_road.webm" in info["stock"]["credits"]
        # A brief that names no place asks for nothing, and then nothing is said to be in the film.
        nothing = stock.for_film(True, "Promo for my beat pack, 20% off")
        assert nothing == {"asked": [], "items": []} and stock.shown({"timeline": info["timeline"]}, nothing) == {"asked": [], "credits": [], "used": []}
        assert stock.for_film(None, "the ocean") is None and stock.for_film("a woman smiling, the sea", "")["asked"] == ["the sea"]
    finally:
        engines.engine().close() if hasattr(engines.engine(), "close") else None
