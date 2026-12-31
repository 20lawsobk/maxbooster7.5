"""Pictures, moving scenes, voices and music from the creative model for MaxCore's renderers.

Every function returns None when the model is not installed, cannot do this or
fails. The renderer then does what it did before the model existed.
"""
from __future__ import annotations

from collections import OrderedDict
import hashlib
import logging
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Optional

from . import active
from .engine import StudioUnavailable, _cores, engine

logger = logging.getLogger("maxcore.studio")
RATE = 44100
# Words for sounds that the model has no voice for. The older synthesizer plays those. (A piano, a guitar, an organ, brass,
# strings and a choir it plays itself now: the words of a request choose them.)
OTHER_SOUNDS = re.compile(r"\b(?:violin|cello|sax(?:ophone)?|harp|banjo|accordion)\b", re.I)
PARTS = {"ensemble": None, "synth": "synth", "bass": "bass", "drums": "drums"}
# "a drums part that fits the reference": one part of a song and not the whole song.
ONE_PART = re.compile(r"\b(drums?|percussion|beat|bass ?line|bass|melody|melodic|lead|chords?|harmony|pads?)\s+(?:part|only|loop|stem|pattern|track only)\b", re.I)
_PART_NAMES = {"drum": "drums", "drums": "drums", "percussion": "drums", "beat": "drums", "bass": "bass", "bassline": "bass",
               "bass line": "bass", "melody": "melody", "melodic": "melody", "lead": "melody", "chord": "chords",
               "chords": "chords", "harmony": "chords", "pad": "chords", "pads": "chords"}


def _seed(value) -> str:
    return hashlib.sha256(str(value).encode("utf-8", "replace")).hexdigest()[:16]


def _tell(what: str, info: dict) -> None:
    """Say in the answer that a trained model made this, and what it is."""
    from ai_model.generation.request_notes import request_notes
    notes = request_notes.get()
    if notes is not None:
        notes["creative_model"] = "maxcore-studio"
        notes.setdefault("creative_model_work", {})[what] = info


def _failed(what: str, exc: Exception) -> None:
    logger.warning("[Studio] %s made the older way: %s", what, exc)


def look(default: str = "auto") -> str:
    """``photo``: the model's camera wherever it can; ``art``: drawings only; ``auto``: the camera for things, wide landscapes
    and requests that name no picture, a drawing for streets, forests and weather."""
    asked = os.environ.get("MAXCORE_STUDIO_LOOK", default).strip().lower()
    return asked if asked in {"auto", "photo", "art"} else default


def _number(name: str, default: float, low: float, high: float) -> float:
    try:
        return max(low, min(high, float(os.environ.get(name, "") or default)))
    except ValueError:
        return default


def _film_look() -> tuple:
    """Look and quality of moving scenes. A photographed second takes about 24 core seconds at ``draft``, so a small
    server draws its films unless the owner asks for photographs."""
    cores = _cores()
    asked = os.environ.get("MAXCORE_STUDIO_FILM_LOOK", "").strip().lower()
    chosen = asked if asked in {"auto", "photo", "art"} else (look() if cores >= 4 or look() != "auto" else "art")
    quality = os.environ.get("MAXCORE_STUDIO_FILM_QUALITY", "").strip().lower()
    return chosen, quality if quality in {"draft", "normal", "high"} else ("normal" if cores >= 12 else "draft")


def trends() -> Optional[list]:
    """The posts of this request's trend report. The model counts what they are about and copies no text from them."""
    if os.environ.get("MAXCORE_STUDIO_TRENDS", "on").strip().lower() in {"0", "off", "false", "no"}:
        return None
    from ai_model.generation.awareness import trend_rows
    rows = trend_rows()
    return rows or None


def _trends_used(info: dict) -> None:
    from ai_model.generation.awareness import note_trend_use
    note_trend_use("picture", (info.get("trends") or {}).get("gave"))


def background(idea: str, width: int, height: int, *, seed=None, style: str = "", mood: str = "", title: str = "", platform: str = "", posts: Optional[list] = None):
    """A photograph or a painted scene as height x width x 3 pixels, and what is on it."""
    model = active()
    if model is None:
        return None
    import numpy as np
    # Painting at most 1080 points wide keeps big covers quick; the picture is soft enough to enlarge.
    scale = min(1.0, 1080 / max(1, min(width, height)))
    w, h = max(64, round(width * scale)), max(64, round(height * scale))
    budget = _number("MAXCORE_STUDIO_PHOTO_SECONDS", 12, 2, 300)
    side = 1080 if _cores() >= 8 else 864 if _cores() >= 4 else 720
    try:
        with tempfile.TemporaryDirectory(prefix="studio-picture-") as folder:
            out = Path(folder) / "pixels"
            info = engine().ask("picture", model, timeout=60 + 3 * budget, patience=30 + budget, idea=str(idea)[:600],
                                style=str(style)[:200], mood=str(mood)[:100], title=title, width=w, height=h,
                                look=look(), budget=budget, side=side, trends=trends() if posts is None else posts, platform=platform,
                                seed=_seed(idea if seed is None else seed), out=str(out))
            w, h = int(info["width"]), int(info["height"])
            pixels = np.frombuffer(out.read_bytes(), np.uint8).reshape(h, w, 3)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("picture", exc)
        return None
    if (w, h) != (width, height):
        from PIL import Image
        pixels = np.asarray(Image.fromarray(pixels, "RGB").resize((width, height), Image.LANCZOS))
    _tell("picture", {k: info.get(k) for k in ("look", "scene", "mood", "time", "object", "matched")})
    _trends_used(info)
    return pixels, info


def moving_scene(idea: str, seconds: float, width: int, height: int, fps: int, out: str, *,
                 index: int = 0, count: int = 1, seed=None, style: str = "", mood: str = "", platform: str = "",
                 posts: Optional[list] = None) -> Optional[dict]:
    """One silent shot in ``out``. All shots with the same idea and seed show the same world."""
    model = active()
    if model is None or seconds <= 0:
        return None
    chosen, quality = _film_look()
    small = max(360, min(720, 135 * max(2, os.cpu_count() or 2)))
    scale = min(1.0, small / max(1, min(width, height)))
    w, h = max(64, int(width * scale) & ~1), max(64, int(height * scale) & ~1)
    try:
        # Shots of one film are made side by side and share the cores.
        light = {"draft": 24, "normal": 76, "high": 150}[quality] * seconds * max(1, min(count, 4)) / _cores() if chosen != "art" else 0
        info = engine().ask("shot", model, timeout=60 + 12 * seconds * (w * h) / 230400 + 2 * light, patience=120 + light,
                            idea=str(idea)[:600], look=chosen, quality=quality, trends=(trends() if posts is None else posts) if chosen != "art" else None,
                            platform=platform, style=str(style)[:200], mood=str(mood)[:100], seconds=seconds, width=w, height=h, fps=fps,
                            index=index, count=count, seed=_seed(idea if seed is None else seed), out=str(out))
    except (StudioUnavailable, OSError) as exc:
        _failed("moving scene", exc)
        return None
    if not os.path.isfile(out) or not os.path.getsize(out):
        return None
    _tell("film", {"look": info.get("look"), "scene": info.get("scene"), "mood": info.get("mood"), "matched": info.get("matched")})
    _trends_used(info)
    return info


LAMPS = {"neon": "gel", "night": "gel", "golden_hour": "sunset", "natural": "window", "studio": "soft", "dramatic": "spot"}
MOVES = {"pan_left": "left", "pan_right": "right", "zoom_in": "push", "dolly_in": "push", "zoom_out": "pull", "dolly_out": "pull",
         "tilt_up": "rise", "crane_up": "rise", "tilt_down": "fall", "crane_down": "fall", "static": "still",
         "orbit": "orbit", "arc": "orbit", "crane": "crane", "handheld": "handheld", "dolly_zoom": "dolly", "reveal": "reveal"}
CAMERA = ("push", "pull", "left", "right", "rise", "fall", "still", "orbit", "crane", "dolly", "reveal", "handheld")


def _within(value, low: float, high: float) -> Optional[float]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return max(low, min(high, number)) if number == number else None


def faders(ask: Any) -> Optional[dict]:
    """The mix as the creative model reads it: faders in decibels, how far the music steps back, the loudness of the whole, three bands a track."""
    if not isinstance(ask, dict):
        return None
    out: dict = {}
    for key, low, high in (("voice", -60, 12), ("music", -60, 12), ("effects", -60, 12), ("loud", -30, -8)):
        number = _within(ask.get(key), low, high)
        if number is not None:
            out[key] = number
    if ask.get("duck") is False:
        out["duck"] = False
    elif _within(ask.get("duck"), 0, 30) is not None and not isinstance(ask.get("duck"), bool):
        out["duck"] = _within(ask.get("duck"), 0, 30)
    if isinstance(ask.get("eq"), dict):
        tone = {track: {band: _within(bands.get(band), -18, 18) for band in ("low", "mid", "high") if _within(bands.get(band), -18, 18) is not None}
                for track, bands in ask["eq"].items() if track in ("voice", "music", "effects") and isinstance(bands, dict)}
        tone = {track: bands for track, bands in tone.items() if bands}
        if tone:
            out["eq"] = tone
    return out or None


def sounds(ask: Any) -> Optional[list]:
    """Sound effects by name, each with its place: a second, or ``start``, ``card``, ``end``, ``cut 2``."""
    if not isinstance(ask, list):
        return None
    out = []
    for item in ask[:40]:
        if not isinstance(item, dict) or not str(item.get("name") or "").strip():
            continue
        at = item.get("at", "start")
        place = _within(at, 0, 1800) if not isinstance(at, str) else at.strip().lower()[:12]
        if place is None or place == "":
            continue
        one = {"name": str(item["name"]).strip().lower()[:20], "at": place}
        for key, low, high in (("gain", -40, 12), ("pan", -1, 1)):
            if _within(item.get(key), low, high) is not None:
                one[key] = _within(item.get(key), low, high)
        out.append(one)
    return out or None


def knobs(ask: Any) -> Optional[dict]:
    """The colour desk: numbers, three numbers for the wheels, curves as lists of points, hue ranges."""
    if not isinstance(ask, dict):
        return None
    out: dict = {}
    for key, low, high in (("exposure", -4, 4), ("temperature", -100, 100), ("tint", -100, 100), ("contrast", 0, 3),
                           ("pivot", 0.05, 0.95), ("saturation", 0, 3), ("lut_mix", 0, 1)):
        if _within(ask.get(key), low, high) is not None:
            out[key] = _within(ask.get(key), low, high)
    for key, low, high in (("lift", -0.5, 0.5), ("gamma", 0.2, 5), ("gain", 0, 4)):
        value = ask.get(key)
        if isinstance(value, list) and len(value) == 3 and all(_within(x, low, high) is not None for x in value):
            out[key] = [_within(x, low, high) for x in value]
        elif _within(value, low, high) is not None and not isinstance(value, bool):
            out[key] = _within(value, low, high)
    points = lambda value: [[_within(p[0], 0, 1), _within(p[1], 0, 1)] for p in value[:16]
                            if isinstance(p, (list, tuple)) and len(p) == 2 and _within(p[0], 0, 1) is not None and _within(p[1], 0, 1) is not None]
    if isinstance(ask.get("curve"), list) and points(ask["curve"]):
        out["curve"] = points(ask["curve"])
    if isinstance(ask.get("curves"), dict):
        each = {ch: points(v) for ch, v in ask["curves"].items() if ch in ("r", "g", "b") and isinstance(v, list) and points(v)}
        if each:
            out["curves"] = each
    if isinstance(ask.get("hues"), list):
        hues = []
        for item in ask["hues"][:8]:
            if not isinstance(item, dict):
                continue
            hue = item.get("hue")
            one = {"hue": hue.strip().lower()[:10] if isinstance(hue, str) else _within(hue, 0, 360)}
            if one["hue"] in (None, ""):
                continue
            for key, low, high in (("width", 8, 180), ("shift", -180, 180), ("saturation", 0, 3), ("lightness", 0.2, 2)):
                if _within(item.get(key), low, high) is not None:
                    one[key] = _within(item.get(key), low, high)
            hues.append(one)
        if hues:
            out["hues"] = hues
    if isinstance(ask.get("lut_cube"), str) and len(ask["lut_cube"]) > 20:
        out["lut_mix"] = out.get("lut_mix", 1.0)
    return out or None


def pieces(ask: Any, picture: bool = False) -> Optional[list]:
    """Titles (free text) or layers (pictures laid over the film), with their places and times; keyframes pass as they are given."""
    if not isinstance(ask, list):
        return None
    out = []
    for item in ask[:40 if not picture else 12]:
        if not isinstance(item, dict):
            continue
        one: dict = {}
        if picture:
            if not isinstance(item.get("picture"), str) or not os.path.isfile(item["picture"]):
                continue
            one["picture"] = item["picture"]
        else:
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            one["text"] = text[:160]
        for key, low, high in (("start", 0, 1800), ("end", 0, 1800), ("x", 0, 1), ("y", 0, 1), ("size", 0.015, 0.4), ("width", 0.02, 1.5),
                               ("opacity", 0, 1), ("part", 1, 40), ("of", 1, 40), ("line", 1, 400)):
            if _within(item.get(key), low, high) is not None:
                one[key] = _within(item.get(key), low, high)
        for key in ("font", "color", "pill", "back", "in", "out", "on"):
            if isinstance(item.get(key), (str, int)) and str(item[key]).strip():
                one[key] = str(item[key]).strip()[:12]
        if isinstance(item.get("keys"), list):
            one["keys"] = [{k: v for k, v in key.items() if isinstance(v, (int, float, str)) and k in ("t", "at", "x", "y", "size", "opacity", "ease")}
                           for key in item["keys"][:40] if isinstance(key, dict)]
        out.append(one)
    return out or None


def drawn(look: dict) -> Any:
    """A presenter of the caller's own: what they are called and what they look like, and nothing else of what was sent."""
    kept = {key: str(look[key]).strip()[:24] for key in ("name", "like", "skin", "hair", "top", "cut", "wears")
            if isinstance(look.get(key), str) and look[key].strip()}
    return kept or True


def first_cut(ask: Any) -> Optional[dict]:
    """Footage in which somebody talks, for its first cut: one camera's clips, or several cameras that ran together."""
    if not isinstance(ask, dict):
        return None
    files = lambda value: [str(f) for f in value[:24] if isinstance(f, str) and os.path.isfile(f)] if isinstance(value, list) else []
    out: dict = {}
    cameras = [files(camera) for camera in ask.get("cameras") or [] if isinstance(camera, list)][:4]
    if len(cameras) >= 2 and all(cameras) and len({len(c) for c in cameras}) == 1:
        out["cameras"] = cameras
    elif files(ask.get("footage")):
        out["footage"] = files(ask.get("footage"))
    else:
        return None
    if isinstance(ask.get("script"), list) and ask["script"]:
        out["script"] = [str(line)[:300] for line in ask["script"] if str(line).strip()][:200]
    if ask.get("music"):
        out["music"] = True
    if _within(ask.get("gap"), 0.2, 3) is not None:
        out["gap"] = _within(ask.get("gap"), 0.2, 3)
    if ask.get("clean") is False:
        out["clean"] = False
    # A sentence said again is kept once and a held "um" goes, unless the caller wants them left in.
    for left_in in ("retakes", "fillers"):
        if ask.get(left_in) is False:
            out[left_in] = False
    return out


def lists() -> Optional[dict]:
    """What can be named in a film request: templates with what each needs, sound effects, looks, presenters, camera moves."""
    model = active()
    if model is None:
        return None
    try:
        return engine().ask("lists", model, timeout=30)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("lists", exc)
        return None


def templates(*, template: str = "", look: str = "", colour: str = "", find: str = "", page: int = 1, size: int = 50) -> dict:
    """A page of the templates a film can start from, each in a design (a look and a colour, as in ``release.noir.gold``):
    ``{count, page, pages, size, templates}``. ``{"error": ...}`` when a template, look or colour is asked for that is not there."""
    model = active()
    if model is None:
        return {"error": "The creative model is not in use"}
    try:
        return engine().ask("templates", model, timeout=30, template=str(template or "")[:40], look=str(look or "")[:20],
                            colour=str(colour or "")[:20], find=str(find or "")[:60], page=max(1, int(page or 1)),
                            size=max(1, min(500, int(size or 50))))
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("templates", exc)
        return {"error": str(exc)[:300]}


def project(timeline: dict, folder: str, *, name: str = "", archive: Optional[str] = None) -> Optional[dict]:
    """A finished film as a project for another editor, in ``folder`` and, with ``archive``, as one .zip."""
    model = active()
    if model is None or not directs() or not isinstance(timeline, dict) or not isinstance(timeline.get("video"), list):
        return None
    try:
        seconds = float(timeline.get("seconds") or 30)
        return engine().ask("project", model, timeout=240 + 120 * seconds / max(1, _cores() / 2), patience=600,
                            timeline=timeline, dir=str(folder), zip=str(archive) if archive else None, name=str(name or "")[:80] or None)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("project", exc)
        return None


def scopes(file: str, *, at: float = 0.0, picture: Optional[str] = None) -> Optional[dict]:
    """What a frame of a film or a picture holds: levels, clipping, histogram, and the three scopes as a picture."""
    model = active()
    if model is None or not os.path.isfile(str(file)):
        return None
    still = str(file).lower().endswith((".png", ".jpg", ".jpeg", ".webp"))
    try:
        return engine().ask("scopes", model, timeout=60, at=max(0.0, float(at or 0)), picture=picture,
                            **({"image_file": str(file)} if still else {"video_file": str(file)}))
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("scopes", exc)
        return None


def own_voice(folder: str, name: str, items: list, *, consent: bool) -> dict:
    """A voice of the caller's own, built in ``folder`` from their recordings. The first recording is the consent line.

    Returns what was built, or ``{"error": why}``: without consent, without the consent line, or when the line is not in the voice of the rest.
    """
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    clean = [{"file": str(item.get("file")), "text": str(item.get("text") or "")[:400]} for item in items[:600]
             if isinstance(item, dict) and os.path.isfile(str(item.get("file")))]
    try:
        made = engine().ask("voice_from", model, timeout=4 * 3600, patience=3600, name=re.sub(r"[^\w-]", "", str(name or "mine"))[:24] or "mine",
                            items=clean, out=str(folder), consent=bool(consent))
        return made
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}


def voice_like(folder: str, name: str, file: str, *, consent: bool) -> dict:
    """A built-in voice set towards the caller's own pitch, pace and brightness, from about half a minute of them talking. The
    recording begins with the consent line. It is not a copy of their voice, and what comes back says so (``says``).

    Returns what was made, or ``{"error": why}``: without consent, without the consent line at the beginning, when that line is not
    in the voice of the rest, or when there is too little talk."""
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    if not os.path.isfile(str(file)):
        return {"error": "The recording was not found."}
    try:
        return engine().ask("voice_like", model, timeout=600, patience=300, name=re.sub(r"[^\w-]", "", str(name or "mine"))[:24] or "mine",
                            file=str(file), out=str(folder), consent=bool(consent))
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}


def one_shot(ask: Any) -> Optional[dict]:
    """What a clip is asked to be, with only what the creative model reads; None when it is not a clip.

    A clip is one shot and the sound of what is seen: from a sentence (``prompt``), from a picture (``image_file``), from a first and
    a last picture (``first_file``, ``last_file``), or an earlier clip made longer (``extend``: that clip's timeline).
    """
    if not isinstance(ask, dict):
        return None
    out: dict = {}
    for key, most in (("prompt", 600), ("say", 220), ("shape", 8), ("look", 20), ("object", 20), ("angle", 8)):
        value = ask.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()[:most]
    for key in ("image_file", "first_file", "last_file", "art_file"):
        value = ask.get(key)
        if isinstance(value, str) and os.path.isfile(value):
            out[key] = value
    if isinstance(ask.get("extend"), dict) and isinstance(ask["extend"].get("ask"), dict) and ask["extend"]["ask"].get("clip"):
        out["extend"] = ask["extend"]
    # The same clip with a thing more or less: its timeline, and what goes in, what comes out, what part of the caller's picture is filled in.
    if isinstance(ask.get("change"), dict) and isinstance(ask["change"].get("ask"), dict) and ask["change"]["ask"].get("clip"):
        out["change"] = ask["change"]
        for key in ("insert", "remove"):
            said = ask.get(key)
            said = [said] if isinstance(said, str) else said if isinstance(said, list) else []
            said = [str(item).strip()[:60] for item in said[:6] if isinstance(item, str) and item.strip()]
            if said:
                out[key] = said
        boxes = ask.get("erase")
        boxes = [boxes] if isinstance(boxes, list) and len(boxes) == 4 and not isinstance(boxes[0], list) else boxes
        try:
            boxes = [[max(0.0, min(1.0, float(v))) for v in box] for box in (boxes or [])[:8] if isinstance(box, list) and len(box) == 4]
        except (TypeError, ValueError):
            boxes = []
        if boxes:
            out["erase"] = boxes
    # Two who talk: [{voice, text}, ...]. One line stays `say` as a string.
    talk = ask.get("say")
    if isinstance(talk, list):
        turns = [{"text": str(item.get("text") or "").strip()[:220], **({"voice": str(item["voice"]).strip()[:24]} if isinstance(item.get("voice"), str) and item["voice"].strip() else {})}
                 for item in talk[:24] if isinstance(item, dict) and str(item.get("text") or "").strip()]
        if len(turns) >= 2:
            out["say"] = turns
        elif turns:
            out["say"] = turns[0]["text"]
    if ask.get("presenters") is True or (isinstance(ask.get("presenters"), list) and ask["presenters"]):
        out["presenters"] = True if ask["presenters"] is True else [str(name)[:24] for name in ask["presenters"][:2]]
    for key, most in (("hear", 16), ("hour", 8)):
        value = ask.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip().lower()[:most]
    if ask.get("alive") is True or ask.get("alive") is False:
        out["alive"] = ask["alive"]
    elif isinstance(ask.get("alive"), list):
        out["alive"] = [part for part in ("sky", "water") if part in ask["alive"]]
    for key in ("morph", "real"):
        if isinstance(ask.get(key), bool):
            out[key] = ask[key]
    try:
        if ask.get("turn"):
            out["turn"] = max(0.2, min(6.3, float(ask["turn"])))
    except (TypeError, ValueError):
        pass
    # The caller's product (a photograph of it on a plain background) and a picture to take the colours from: files that are there.
    product = ask.get("product")
    if isinstance(product, dict) and isinstance(product.get("file"), str) and os.path.isfile(product["file"]):
        place = {"file": product["file"]}
        for key, low, high in (("x", 0.0, 1.0), ("base", 0.1, 1.0), ("width", 0.05, 1.2)):
            try:
                if product.get(key) is not None:
                    place[key] = max(low, min(high, float(product[key])))
            except (TypeError, ValueError):
                pass
        out["product"] = place
    if isinstance(ask.get("style_picture"), str) and os.path.isfile(ask["style_picture"]):
        out["style_picture"] = ask["style_picture"]
    move = str(ask.get("move") or "").strip().lower()
    move = MOVES.get(move, move)
    if move in CAMERA:
        out["move"] = move
    for key in ("sound", "music", "captions", "grade"):
        if isinstance(ask.get(key), bool):
            out[key] = ask[key]
    try:
        if ask.get("seconds"):
            out["seconds"] = max(1.0 if "extend" in out else 2.0, min(20.0, float(ask["seconds"])))
    except (TypeError, ValueError):
        pass
    return out if any(key in out for key in ("prompt", "image_file", "first_file", "extend", "change")) else None


def directs() -> bool:
    """Whether the model makes whole films itself: words, voice, song, pictures and cut in one hand."""
    return active() is not None and os.environ.get("MAXCORE_STUDIO_DIRECTOR", "on").strip().lower() not in {"0", "off", "false", "no"}


def mix_tape(brief: str, out: str, *, width: int = 1280, height: int = 720, minutes: float = 30.0, tracks: Optional[int] = None,
             styles: Optional[list] = None, name: str = "", artist: str = "", fps: int = 24, seed=None, band: str = "") -> Optional[dict]:
    """A mix film in ``out``: new songs back to back, each with its own moving picture and its title, up to half an hour. The tracks
    are its chapters and ``tracklist`` is the list to put under it. None when the creative model is not in use or it could not be made.
    At 1280 x 720 on two cores it takes about as long to make as it plays; smaller is much faster."""
    model = active()
    if model is None or not directs() or not (str(brief or "").strip() or styles):
        return None
    minutes = max(1.0, min(30.0, float(minutes or 30)))
    ask = {"brief": str(brief or "")[:600] or None, "width": int(width) & ~1, "height": int(height) & ~1, "minutes": minutes,
           "tracks": max(1, min(16, int(tracks))) if tracks else None, "styles": [str(style)[:20].lower() for style in styles][:8] if styles else None,
           "name": str(name or "")[:60] or None, "artist": str(artist or "")[:40] or None, "fps": max(12, min(30, int(fps or 24))),
           "seed": _seed(brief if seed is None else seed), "band": band if band in ("recorded", "synth") else None}
    try:
        info = engine().ask("tape", model, timeout=900 + minutes * 60 * 3 / max(1, _cores() / 2), patience=900, out=str(out),
                            **{key: value for key, value in ask.items() if value is not None})
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("tape", exc)
        return None
    if not os.path.isfile(out) or os.path.getsize(out) < 1000:
        return None
    _tell("tape", {"made": "whole", "tracks": len(info.get("tracks") or []), "seconds": info.get("seconds")})
    return info


def finished_film(brief: str, out: str, *, width: int, height: int, seconds: float, fps: int = 24, seed=None, platform: str = "",
                  script: Optional[list] = None, voice: Any = False, name: str = "", topic: str = "", mood: str = "", style: str = "",
                  bpm=None, song: Optional[str] = None, audio: bool = True, lighting: str = "", move: str = "",
                  pictures: Optional[list] = None, posts: Optional[list] = None, change: str = "",
                  logo: Optional[str] = None, color: str = "", finish: str = "", presenter: Any = None, presenter_at: str = "",
                  clips: Optional[list] = None, lyrics: Optional[str] = None, whole: bool = False,
                  timeline: Optional[dict] = None, edits: Any = None, reference: Optional[str] = None,
                  clip: Optional[dict] = None, mix: Optional[dict] = None, effects: Optional[list] = None,
                  colour: Optional[dict] = None, titles: Optional[list] = None, layers: Optional[list] = None, sharp: Any = False,
                  voiceover: Optional[str] = None, own_voice: Optional[str] = None, template: Optional[str] = None,
                  fields: Optional[dict] = None, talk: Optional[dict] = None, reference_match: Optional[list] = None,
                  long_form: bool = False, stock: Any = None, language: str = "", notes: Any = None) -> Optional[dict]:
    """A finished film in ``out``, or None when the caller should make it the older way.

    ``script`` keeps its words exactly; without one the model writes them. ``voice`` speaks them (True, or a voice's name).
    ``song`` is the customer's own: the film takes its best stretch and cuts on its beat; with ``whole`` it is the whole song, made in
    chapters, and so is a ``script`` of more than a minute. ``finish`` names a look (``noir``, ``vhs`` ...), ``presenter`` a drawn person who
    speaks the words, ``clips`` are the customer's own film, ``reference`` is a film whose pace of cutting this one takes. ``timeline`` with ``edits`` makes a finished film again with pieces changed.
    ``clip`` asks for one shot instead of a film (see ``one_shot``): no cuts, no words on it, no card, the sound of what is seen.
    ``mix`` sets the faders (``voice``, ``music``, ``effects`` in decibels, ``duck``, ``loud``, ``eq``), ``effects`` are sounds by name with
    their place, ``colour`` the colour desk (with ``lut_cube``: the text of a .cube file), ``titles`` and ``layers`` free text and pictures on
    the film, ``sharp`` draws it at its full size. ``voiceover`` is a recording that tells the film, ``own_voice`` the folder of a voice the
    caller built of themselves. ``template`` with ``fields`` starts from a template. ``talk`` makes the first cut of footage in which
    somebody talks (``footage`` or ``cameras``, with ``script`` and ``music``). ``long_form`` has the model write a long film in chapters.
    ``stock`` puts free pictures between the film's own (``True``: of the places and things the brief names; a text names them; a dict
    with ``words``, ``clips`` and ``most`` says more). The answer's ``stock`` lists what its shots show, each with its credit.
    ``notes`` (a text or a list of points, with ``# headings`` if you like) become the script when none is given: your points in your
    order, made speakable, cut to the length of a short film, nothing added; the answer's ``notes`` says what was left out.
    ``language`` (``de``, ``es`` ...) has the ``script`` spoken by a voice model registered for that language (``registry``); the
    built-in voices speak English only, so without such a model the film has no voice and its answer says so.
    """
    model = active()
    lines = [str(line)[:400] for line in script if str(line).strip()][:400] if script else None
    shot = one_shot(clip)
    cut = first_cut(talk)
    start = str(template or "").strip().lower()[:40] or None
    long = not shot and not cut and (bool(whole and song) or bool(long_form) or
                                     (lines is not None and sum(len(line.split()) for line in lines) > 150))
    if model is None or not directs() or (clip is not None and not shot) or (talk is not None and not cut):
        return None
    if not shot and not cut and not start and (not str(brief or "").strip() or not (long or 4 <= float(seconds) <= 120)):
        return None
    if shot and "extend" not in shot and "change" not in shot and "prompt" not in shot and "image_file" not in shot and "first_file" not in shot:
        return None
    if shot and "seconds" not in shot and "extend" not in shot and "change" not in shot:
        shot["seconds"] = max(2.0, min(20.0, float(seconds or 8)))
    cores = _cores()
    tongue, spoken, spoken_file = str(language or "").strip().lower()[:12], None, None
    if tongue and not tongue.startswith("en") and voice and not voiceover and not shot and not cut:
        # Another language: a voice model registered for it reads the script, and the film is cut to that recording.
        from . import registry
        spoken = {"asked": tongue, "model": None}
        if lines:
            handle = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
            handle.close()
            try:
                said = registry.speak(lines, tongue, handle.name)
            except (registry.Refused, OSError, ValueError) as exc:
                logger.warning("[Studio] no voice in %s: %s", tongue, exc)
                said = None
            if said:
                spoken, spoken_file, voiceover = {"asked": tongue, **said}, handle.name, handle.name
            else:
                os.remove(handle.name)
        if spoken["model"] is None:
            voice = False
    about = {"brief": str(brief)[:600], "width": int(width) & ~1, "height": int(height) & ~1, "seconds": None if long else float(seconds),
             "fps": max(12, min(30, int(fps or 24))), "seed": _seed(brief if seed is None else seed), "platform": platform or None,
             "voice": voice_for(voice) if isinstance(voice, str) else bool(voice), "name": str(name or "")[:60] or None,
             "topic": str(topic or "")[:60] or None, "mood": str(mood or "")[:40] or None, "style": str(style or "")[:40] or None,
             "bpm": float(bpm) if bpm and 50 <= float(bpm) <= 190 else None, "audio": bool(audio),
             "light": LAMPS.get(str(lighting or "").lower()), "move": MOVES.get(str(move or "").lower()), "look": look(),
             "script": lines if long else [line[:220] for line in lines][:12] if lines else None,
             "song_file": song, "pictures": pictures or None, "change": str(change or "")[:300] or None, "logo": logo,
             "color": str(color or "")[:7] or None, "trends": trends() if posts is None else posts,
             "finish": str(finish or "").strip().lower()[:20] or None, "presenter_at": str(presenter_at or "").strip().lower()[:10] or None,
             "presenter": (drawn(presenter) if isinstance(presenter, dict) else str(presenter).strip().lower()[:20] if isinstance(presenter, str) and presenter.strip() else True) if presenter else None,
             "clips": [str(clip) for clip in clips][:24] if clips else None, "lyrics": str(lyrics)[:20000] if lyrics else None,
             "whole": True if whole and song else None, "timeline": timeline if isinstance(timeline, dict) else None,
             "edits": edits if isinstance(edits, (list, dict)) and edits else None, "reference_file": reference or None,
             "clip": shot, "talk": cut, "template": start, "mix": faders(mix), "sfx": sounds(effects), "colour": knobs(colour),
             "titles": pieces(titles), "layers": pieces(layers, picture=True), "sharp": "full" if sharp == "full" else True if sharp else None,
             "voice_file": voiceover if voiceover and os.path.isfile(voiceover) else None,
             "voice_dir": own_voice if own_voice and (os.path.isfile(os.path.join(own_voice, "voice.gz")) or os.path.isfile(os.path.join(own_voice, "like.json"))) else None,
             "reference_match": [str(x)[:12] for x in reference_match][:3] if reference_match else None,
             "long": True if long_form and not shot and not cut else None}
    if notes and not lines and not shot and not cut and not start:
        about["notes"] = [str(point)[:2000] for point in notes][:400] if isinstance(notes, (list, tuple)) else str(notes)[:40000]
        if not (4 <= float(seconds or 0) <= 75):
            about["seconds"] = None  # as long as the notes need; many of them make a film in chapters
    free_stock = None
    if stock and not shot and not cut:
        from . import stock as library
        try:
            free_stock = library.for_film(stock, " ".join(str(part or "") for part in (brief, topic)))
        except Exception as exc:  # the stock is an extra: the film is made without it
            logger.info("[Studio] no stock for this film: %s", exc)
        if free_stock and free_stock["items"]:
            about["broll"] = [item["path"] for item in free_stock["items"]]
    if start or cut:
        # A template makes the brief from what it is given, and footage is as long as what is said in it.
        about["seconds"] = float(seconds) if seconds and 4 <= float(seconds) <= 120 else None
        if not str(brief or "").strip():
            about["brief"] = None
    if start and isinstance(fields, dict):
        for key, value in list(fields.items())[:40]:
            if isinstance(key, str) and re.fullmatch(r"[a-z_]{2,20}", key) and about.get(key) is None and key not in ("out", "template"):
                about[key] = value if isinstance(value, (int, float, bool)) else str(value)[:600] if isinstance(value, str) else (
                    [str(item)[:300] for item in value][:12] if isinstance(value, list) else None)
    lut = None
    if about["colour"] and isinstance((colour or {}).get("lut_cube"), str) and 20 < len(colour["lut_cube"]) < 3_000_000:
        handle = tempfile.NamedTemporaryFile("w", suffix=".cube", delete=False, encoding="utf-8")
        handle.write(colour["lut_cube"])
        handle.close()
        lut = handle.name
        about["colour"]["lut_file"] = lut
    try:
        # On two cores a second of finished film takes about seven; the clock is set for a busy server.
        # A long film is as long as its song or its words: half an hour at most.
        length = 1800.0 if long and whole and song else (max(60.0, sum(len(line.split()) for line in lines) / 2.2) if lines else 300.0) if long else (160.0 if "extend" in shot or "change" in shot else 24.0) if shot else 120.0 if cut or start else float(seconds)
        info = engine().ask("film", model, timeout=180 + 60 * length / max(1, cores / 2), patience=600,
                            out=str(out), **{k: v for k, v in about.items() if v is not None})
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("film", exc)
        return None
    finally:
        for held in (lut, spoken_file):
            if held:
                try:
                    os.remove(held)
                except OSError:
                    pass
    if not os.path.isfile(out) or os.path.getsize(out) < 1000:
        return None
    if spoken is not None:
        info["language"] = spoken
    _tell("film", {"look": look(), "made": "whole", "shots": info.get("shots"), "lines": info.get("lines"), "bpm": info.get("bpm")})
    from ai_model.generation.awareness import note_trend_use
    note_trend_use("film", (info.get("trends") or {}).get("gave"))
    if free_stock is not None:
        from . import stock as library
        info["stock"] = library.shown(info, free_stock)
    return info


VOICES = ("joe", "kathleen", "mike")


def voice_for(asked) -> Optional[str]:
    """The recorded voice for a voice name of MaxCore, or None when the narrator program must read (another language).

    MaxCore names voices as eSpeak does: "en-us", "en-gb", "en-us+f3" (a woman), "fr".
    """
    own = os.environ.get("MAXCORE_STUDIO_VOICE", "joe").strip().lower()
    if own in {"off", "none", "espeak"}:
        return None
    own = own if own in VOICES else "joe"
    name = str(asked or "").strip().lower()
    if name in VOICES:
        return name
    if name and not re.match(r"en(?:[-_+]|$)", name) and name not in {"male", "female", "man", "woman", "default"}:
        return None
    return "kathleen" if re.search(r"\+f\d*\b|female|woman", name) else own


def speech(text: str, out: str, *, voice: str, speed: float = 1.0, pitch: float = 0.0) -> Optional[dict]:
    """The text read aloud by a recorded person, as a 44.1 kHz mono WAV in ``out``."""
    model = active()
    if model is None or not str(text or "").strip():
        return None
    import numpy as np
    import wave
    try:
        with tempfile.TemporaryDirectory(prefix="studio-voice-") as folder:
            raw = Path(folder) / "samples"
            info = engine().ask("voice", model, timeout=60 + len(text) / 20, patience=30, text=str(text)[:6000], voice=voice,
                                speed=float(speed), pitch=float(pitch), out=str(raw))
            samples = np.fromfile(raw, np.float32)
        if not len(samples) or not np.isfinite(samples).all():
            return None
        with wave.open(str(out), "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(RATE)
            wav.writeframes((np.clip(samples, -1, 1) * 32767).round().astype("<i2").tobytes())
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("voice", exc)
        return None
    _tell("voice", {"name": info.get("voice"), "seconds": round(float(info["seconds"]), 2)})
    return info


_compositions: "OrderedDict[str, dict]" = OrderedDict()


def composition(job_id: str) -> Optional[dict]:
    """What the model composed for this job, if it did."""
    return _compositions.get(job_id)


def _samples(file, sample_rate: int, frames: int):
    """Stereo samples of exactly this many frames at the rate asked for."""
    import numpy as np
    samples = np.fromfile(file, np.float32).reshape(-1, 2)
    if sample_rate != RATE:
        from math import gcd
        from scipy.signal import resample_poly
        share = gcd(int(sample_rate), RATE)
        samples = resample_poly(samples, sample_rate // share, RATE // share, axis=0).astype(np.float32)
    if len(samples) < frames:
        samples = np.concatenate([samples, np.zeros((frames - len(samples), 2), np.float32)])
    return np.ascontiguousarray(samples[:frames])


def stems(made: Optional[dict], folder, name: str, seconds: float, sample_rate: int, *, fade_in: float = 0.0,
          fade_out: float = 0.0, fine: bool = False) -> Optional[dict]:
    """Drums, bass and melody of a song the model composed, each played alone. Together they are the song again.

    With ``fine`` every kind of sound comes by itself (kick, snare, clap, hats, percussion, cymbals, bass, pad, keys, lead,
    second, and the voice and its doubles when the song is sung): as many as sound in this song.
    The older way guesses the parts from the finished mix. It stays for songs the model did not make.
    """
    again = (made or {}).get("again")
    if not again or active() is None:
        return None
    import numpy as np
    import wave
    frames, files = int(seconds * sample_rate), {}
    names = ("drums", "bass", "melody") + (("vocals",) if again["ask"].get("vocals") or again["ask"].get("persona") else ())
    ramp = np.ones(frames, np.float32)
    head, tail = min(frames, int(fade_in * sample_rate)), min(frames, int(fade_out * sample_rate))
    if head:
        ramp[:head] *= np.linspace(0, 1, head, dtype=np.float32)
    if tail:
        ramp[-tail:] *= np.linspace(1, 0, tail, dtype=np.float32)
    try:
        with tempfile.TemporaryDirectory(prefix="studio-stems-") as desk:
            parts = {part: str(Path(desk) / part) for part in names}
            if fine:
                told = engine().ask("stems", Path(again["model"]), timeout=120 + 14 * seconds, patience=60, fine=True, dir=desk, **again["ask"])
                parts = {part: str(Path(desk) / part) for part in (told.get("stems") or {}) if re.fullmatch(r"[a-z]{2,12}", part)}
            else:
                engine().ask("stems", Path(again["model"]), timeout=60 + 4 * seconds, patience=60, files=parts, **again["ask"])
                parts = {part: file for part, file in parts.items() if os.path.isfile(file)}
            for part, file in parts.items():
                samples = _samples(file, sample_rate, frames) * float(again["level"]) * ramp[:, None]
                out = Path(folder) / f"{name}_stem_{part}.wav"
                with wave.open(str(out), "wb") as wav:
                    wav.setnchannels(2)
                    wav.setsampwidth(2)
                    wav.setframerate(int(sample_rate))
                    wav.writeframes((np.clip(samples, -1, 1) * 32767).round().astype("<i2").tobytes())
                files[part] = out
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("stems", exc)
        for file in files.values():
            file.unlink(missing_ok=True)
        return None
    return files


_song_words: "OrderedDict[str, dict]" = OrderedDict()


# What a request may say about the song itself, beyond its words: the bar ("3/4"), instruments by name, a desk, a persona,
# your sound (a profile that leads it, or rounds of chords the model leans toward), how far the voice stands above the band, and
# who plays ("recorded": the recorded instruments where the band has them, which is what is done when nothing is said; "synth"),
# and sounds of the caller's own ("own": {"kick": {"file": ...}, "bass": {"file": ..., "note": "A1"}}: one hit of a drum plays that
# drum, one note of an instrument plays that part).
SONG_EXTRAS = ("metre", "instruments", "desk", "persona", "profile", "lean", "above", "band", "own")


def words_for(job_id: str, *, lyrics: Optional[str] = None, vocals: bool = False, voice: str = "", flow: str = "",
              extras: Optional[dict] = None) -> None:
    """The words the song of this job is to be sung with (or, with ``vocals`` alone, words the model writes itself), and
    what else the request says about the song (``extras``, see SONG_EXTRAS)."""
    text = str(lyrics or "").strip()[:6000]
    more = {key: value for key, value in (extras or {}).items() if key in SONG_EXTRAS and value not in (None, "", {}, [])}
    if not text and not vocals and not more:
        _song_words.pop(job_id, None)
        return
    asked = str(flow or "").strip().lower()
    entry = dict(more)
    if text or vocals:
        entry.update({"lyrics": text or None, "vocals": True, "voice": (voice if os.path.isfile(os.path.join(str(voice), "voice.gz")) else voice_for(voice)) if voice else None,
                      "flow": asked if asked in {"rap", "sing"} else None})
    _song_words[job_id] = entry
    while len(_song_words) > 256:
        _song_words.popitem(last=False)


def track(job_id: str, bpm: float, key: str, seconds: float, genre: str, mood: str, sample_rate: int,
          instrument: str = "ensemble", arrangement: str = "structured"):
    """A whole song as interleaved stereo samples of exactly the length asked for."""
    model = active()
    if model is None or seconds < 1 or instrument not in PARTS or OTHER_SOUNDS.search(mood or ""):
        return None
    import numpy as np
    frames = int(seconds * sample_rate)
    asked = ONE_PART.search(mood or "") if instrument == "ensemble" else None
    part = _PART_NAMES[asked.group(1).lower()] if asked else PARTS[instrument]
    ask = {"genre": genre or "", "mood": (mood or "")[:600], "bpm": float(bpm), "key": key or "",
           "seconds": frames / sample_rate + 2 / RATE, "part": part, "arrangement": arrangement, "seed": _seed(job_id)}
    sung = _song_words.pop(job_id, None)
    if sung and instrument == "ensemble" and not asked:
        ask.update({k: v for k, v in sung.items() if v is not None})
    try:
        with tempfile.TemporaryDirectory(prefix="studio-song-") as folder:
            out = Path(folder) / "samples"
            info = engine().ask("song", model, timeout=60 + seconds * (3 if ask.get("vocals") or ask.get("persona") else 1) * (3 if ask.get("desk") or ask.get("profile") else 1), patience=60, out=str(out), **ask)
            samples = _samples(out, sample_rate, frames)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("song", exc)
        return None
    peak = float(np.abs(samples).max())
    if not np.isfinite(peak) or peak < 1e-4:
        return None
    # The same loudest point as the synthesizer had, so that everything after it keeps its levels.
    samples = np.clip(samples * (0.92 / peak), -1, 1).astype(np.float32)
    _tell("music", {k: info.get(k) for k in ("style", "bpm", "key", "chords", "metre", "instruments", "persona", "led", "band", "recorded", "own") if info.get(k) is not None})
    info["again"] = {"model": str(model), "ask": {**ask, "gain": info.get("gain")}, "level": 0.92 / peak}
    _compositions[job_id] = info
    while len(_compositions) > 256:
        _compositions.popitem(last=False)
    return samples.reshape(-1), info


# ── A recording of the caller's own, listened to and made again ──────────────────────────────────────────────────────────────────
def mark_check(file: str) -> dict:
    """Does a film carry the mark that says a machine made it? ``{made_by_machine, picture, sound, says}`` or ``{"error": why}``.

    Every film and clip of the creative model carries it: a faint pattern in the picture, one in the sound, and words in the file's
    details. It is still found after the file was encoded again or made smaller; a copy that was cropped may have lost it.
    """
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    if not os.path.isfile(str(file)):
        return {"error": "That film is not there."}
    try:
        return engine().ask("mark", model, timeout=300, patience=120, file=str(file))
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}


def cutout(file: str, out: str) -> dict:
    """A thing photographed on a plain background, taken off it, as a PNG with a soft shadow: ``{file, kept, plain}`` or ``{"error": why}``."""
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    if not os.path.isfile(str(file)):
        return {"error": "That picture is not there."}
    try:
        return engine().ask("cutout", model, timeout=120, patience=60, file=str(file), out=str(out))
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}


def clip_lists() -> Optional[dict]:
    """What a clip can be asked for: camera moves, sounds by name, what moves in a place, what can be put in and taken out."""
    model = active()
    if model is None:
        return None
    try:
        return engine().ask("clip_lists", model, timeout=30)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("clip lists", exc)
        return None


def _on_recording(job: str, file: str, timeout: float, **ask) -> dict:
    """One job of the model on a recording. Returns what it made, or ``{"error": why}`` (the model says plainly what it cannot do)."""
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    if not os.path.isfile(str(file)):
        return {"error": "That recording is not there."}
    try:
        return engine().ask(job, model, timeout=timeout, patience=120, audio_file=str(file),
                            **{key: value for key, value in ask.items() if value not in (None, "", {}, [])})
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}


def _said(recording: Optional[dict]) -> dict:
    """What the caller says about the recording itself, taken as said: its tempo, its key, the second its first bar begins at."""
    told = recording if isinstance(recording, dict) else {}
    return {"recording_bpm": _within(told.get("bpm"), 40, 220), "recording_key": str(told.get("key") or "")[:20] or None,
            "first_bar": _within(told.get("first_bar"), 0, 600)}


def song_lists() -> Optional[dict]:
    """What a song request can name: styles, bars, instruments, stems."""
    model = active()
    if model is None:
        return None
    try:
        return engine().ask("song_lists", model, timeout=30)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("song lists", exc)
        return None


def chords(file: str, *, recording: Optional[dict] = None) -> dict:
    """The chords of a recording: its tempo, where its bars begin, its key, and the chord of every bar with how sure it is."""
    return _on_recording("chords", file, 120, **_said(recording))


def cover(file: str, out: str, *, genre: str = "", mood: str = "", prompt: str = "", bpm: Optional[float] = None, metre: str = "",
          instruments: Optional[dict] = None, desk: Optional[dict] = None, lyrics: Optional[str] = None, vocals: bool = False,
          voice: str = "", flow: str = "", persona: Optional[dict] = None, seed=None, recording: Optional[dict] = None) -> dict:
    """A cover of a recording: its chords, form, key and tempo played by the model in another style, with a tune of its own; sung when
    words come with it. A WAV at ``out``."""
    asked = str(flow or "").strip().lower()
    return _on_recording("cover", file, 600, out=str(out), genre=str(genre or "")[:60], mood=str(mood or "")[:300], prompt=str(prompt or "")[:600],
                         bpm=_within(bpm, 50, 190), metre=str(metre or ""), instruments=instruments, desk=desk,
                         lyrics=str(lyrics or "").strip()[:6000] or None, vocals=bool(vocals) or None,
                         voice=(voice if os.path.isfile(os.path.join(str(voice), "voice.gz")) else voice_for(voice)) if voice else None,
                         flow=asked if asked in {"rap", "sing"} else None, persona=persona, seed=_seed(seed if seed is not None else file),
                         **_said(recording))


def band(file: str, out: str, *, band_out: Optional[str] = None, genre: str = "", mood: str = "", prompt: str = "", parts: Optional[list] = None,
         instruments: Optional[dict] = None, below: Optional[float] = None, loud: Optional[float] = None, seed=None,
         recording: Optional[dict] = None) -> dict:
    """A band under a recording: drums, bass and keys (or the ``parts`` asked for) on its bars and chords, a little under it. A WAV at
    ``out``; the band alone at ``band_out``."""
    return _on_recording("band", file, 600, out=str(out), band_out=str(band_out) if band_out else None, genre=str(genre or "")[:60],
                         mood=str(mood or "")[:300], prompt=str(prompt or "")[:600],
                         parts=[str(part).lower() for part in (parts or [])][:4] or None, instruments=instruments,
                         below=_within(below, -12, 24), loud=_within(loud, -30, -6), seed=_seed(seed if seed is not None else file),
                         **_said(recording))


def play_on(file: str, out: str, *, seconds: float = 30.0, genre: str = "", mood: str = "", prompt: str = "",
            instruments: Optional[dict] = None, seed=None, recording: Optional[dict] = None) -> dict:
    """The model plays on after a recording, from the bar line after its last full bar, in its key and on its chords. A WAV at ``out``."""
    return _on_recording("play_on", file, 600, out=str(out), seconds=_within(seconds, 4, 600), genre=str(genre or "")[:60],
                         mood=str(mood or "")[:300], prompt=str(prompt or "")[:600], instruments=instruments,
                         seed=_seed(seed if seed is not None else file), **_said(recording))


def apart(file: str, folder: str) -> dict:
    """A recording taken apart roughly: drums, bass, middle and rest as WAV files in ``folder``. The four add up to the recording."""
    return _on_recording("apart", file, 900, dir=str(folder))


def sound_profile(files: list, traits: Optional[list] = None) -> dict:
    """Your sound: the profile of these recordings (and of the traits kept from earlier ones). Returns {"profile", "traits"}."""
    model = active()
    if model is None:
        return {"error": "The creative model is not in use."}
    there = [str(file) for file in (files or []) if os.path.isfile(str(file))][:40]
    kept = [trait for trait in (traits or []) if isinstance(trait, dict)][:400]
    if not there and not kept:
        return {"error": "No recording to listen to."}
    try:
        return engine().ask("profile", model, timeout=120 + 60 * len(there), patience=120, files=there, traits=kept)
    except (StudioUnavailable, OSError, ValueError) as exc:
        return {"error": str(exc)[:300]}
