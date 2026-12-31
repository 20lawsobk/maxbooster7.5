"""One place for the models: only a first-party model with its files and its rights is taken, and a registered voice speaks a film."""
import hashlib
import json
from pathlib import Path
import shutil

import pytest

from ai_model import studio
from ai_model.studio import engine as engines, media, registry
from ai_model.studio.registry import Refused

# A stand-in for a voice model somebody trained: it hums each line (a pause between the lines) so that the plug can be tried.
SPEAK = '''import json, math, struct, sys, wave
ask = json.load(sys.stdin)
rate, out = 24000, []
for line in ask["lines"]:
    for word in line.split():
        n = int(rate * 0.28)
        out += [0.5 * math.sin(math.pi * i / n) ** 0.5 * sum(math.sin(2 * math.pi * 130 * h * i / rate) / h for h in (1, 2, 3, 5)) for i in range(n)]
        out += [0.0] * int(rate * 0.05)
    out += [0.0] * int(rate * 0.7)
with wave.open(ask["out"], "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
    w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, v * 0.5)) * 32000)) for v in out))
print(json.dumps({"says": "hummed in " + ask["language"]}))
'''


def model(at: Path, **change) -> Path:
    at.mkdir(parents=True, exist_ok=True)
    (at / "speak.py").write_text(SPEAK, encoding="utf-8")
    (at / "weights.bin").write_bytes(b"\x01\x02" * 400)
    told = {"name": "hum-de", "version": "3", "capability": "speech", "languages": ["de"], "made_by": "first-party", "runs": ["python3", "speak.py"],
            "trained_on": [{"what": "2 h of my own reading", "rights": "own"}],
            "files": {name: hashlib.sha256((at / name).read_bytes()).hexdigest() for name in ("speak.py", "weights.bin")}}
    told.update(change)
    (at / "model.json").write_text(json.dumps({key: value for key, value in told.items() if value is not None}), encoding="utf-8")
    return at


def test_only_a_first_party_model_with_its_files_and_its_rights_is_taken(tmp_path):
    where = tmp_path / "registry"
    where.mkdir()
    (tmp_path / "outside.py").write_text("print(1)")
    for why, change in (("first-party", {"made_by": "elevenlabs"}), ("trained_on", {"trained_on": None}),
                        ("trained_on", {"trained_on": [{"what": "voices from the web", "rights": "scraped"}]}),
                        ("no address", {"runs": ["python3", "speak.py", "--api=https://api.example.com/v1"]}),
                        ("begins with", {"runs": ["bash", "speak.py"]}), ("own folder", {"runs": ["python3", "../outside.py"]}),
                        ("among the model's files", {"runs": ["python3", "model.json"]}), ("languages", {"languages": None}),
                        ("capability", {"capability": "face-swap"}), ("name", {"name": "Hum DE"})):
        with pytest.raises(Refused, match=why):
            registry.register(model(tmp_path / "bad", **change), where=where)
    changed = model(tmp_path / "changed")
    (changed / "weights.bin").write_bytes(b"other weights")
    with pytest.raises(Refused, match="not the file its hash names"):
        registry.register(changed, where=where)
    assert registry.listing(where)["registered"] == [] and registry.serving("speech", language="de", where=where) is None

    taken = registry.register(model(tmp_path / "good"), where=where)
    assert taken["name"] == "hum-de" and taken["serves"] and (where / "hum-de" / "weights.bin").is_file()
    told = registry.listing(where)
    assert [(one["name"], one["capability"], one["languages"], one["serves"]) for one in told["registered"]] == [("hum-de", "speech", ["de"], True)]
    assert told["registered"][0]["trained_on"] == [{"what": "2 h of my own reading", "rights": "own"}]
    assert {one["capability"] for one in told["built_in"]} >= {"words", "picture", "film", "clip", "song", "speech"}
    assert next(one for one in told["open"] if one["capability"] == "speech")["served_for"] == ["de"]
    assert "served_for" not in next(one for one in told["open"] if one["capability"] == "picture")
    assert registry.serving("speech", language="de-AT", where=where)["name"] == "hum-de" and registry.serving("speech", language="fr", where=where) is None
    assert registry.serving("picture", where=where) is None
    # It is asked on its standard input and answers with a line of JSON; none of this server's secrets go with the request.
    out = tmp_path / "said.wav"
    assert registry.speak(["Guten Abend.", "Das ist mein Lied."], "de", str(out), where=where) == {"model": "hum-de", "version": "3", "language": "de", "says": "hummed in de"}
    assert out.stat().st_size > 20000
    # A file that changed after it was registered: the model is no longer used.
    (where / "hum-de" / "speak.py").write_text(SPEAK + "\n# changed afterwards\n")
    assert registry.serving("speech", language="de", where=where) is None and registry.speak(["Hallo"], "de", str(out), where=where) is None
    assert registry.remove("hum-de", where=where) and registry.listing(where)["registered"] == [] and not (where / "hum-de").exists()
    assert registry.remove("hum-de", where=where) is False


@pytest.mark.skipif(not shutil.which("node") or not shutil.which("ffmpeg"), reason="needs node and ffmpeg")
def test_a_registered_voice_speaks_a_film_in_its_language_and_without_one_the_film_says_so(tmp_path, monkeypatch):
    monkeypatch.setenv("MAXCORE_STUDIO_LOOK", "art")
    monkeypatch.setenv("MAXCORE_STUDIO_MODELS_DIR", str(tmp_path / "registry"))
    monkeypatch.setattr(studio, "_active", Path(studio.__file__).resolve().parent / "core/model/model.json")
    registry.register(model(tmp_path / "good"))
    words = ["Nachtbus ist jetzt da.", "Hör es auf dem Heimweg.", "Pack es in deine Playlist."]
    try:
        info = media.finished_film("Reel for Nachtbus", str(tmp_path / "de.mp4"), width=180, height=320, seconds=10, seed="r", script=words,
                                   voice=True, language="de", posts=[])
        assert info["language"] == {"asked": "de", "model": "hum-de", "version": "3", "language": "de", "says": "hummed in de"}
        assert info["voice"] and info["lines"] == words
        shown = " ".join(caption["text"] for caption in info["captions"])
        assert "Nachtbus" in shown and "Playlist." in shown
        # No registered voice speaks French: the built-in English voices are not put on French words.
        none = media.finished_film("Reel for Bus de nuit", str(tmp_path / "fr.mp4"), width=180, height=320, seconds=8, seed="r",
                                   script=["Bus de nuit est sorti."], voice=True, language="fr", posts=[])
        assert none["language"] == {"asked": "fr", "model": None} and not none["voice"] and none["lines"] == ["Bus de nuit est sorti."]
    finally:
        engines.engine().close() if hasattr(engines.engine(), "close") else None
