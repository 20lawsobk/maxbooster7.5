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
from typing import Optional

from . import active
from .engine import StudioUnavailable, _cores, engine

logger = logging.getLogger("maxcore.studio")
RATE = 44100
# Words for sounds that the model has no voice for. The older synthesizer plays a piano.
OTHER_SOUNDS = re.compile(r"\b(?:piano|guitar|violin|cello|sax(?:ophone)?|trumpet|brass|harp|banjo|accordion)\b", re.I)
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
    return out if any(key in out for key in ("prompt", "image_file", "first_file", "extend")) else None


def directs() -> bool:
    """Whether the model makes whole films itself: words, voice, song, pictures and cut in one hand."""
    return active() is not None and os.environ.get("MAXCORE_STUDIO_DIRECTOR", "on").strip().lower() not in {"0", "off", "false", "no"}


def finished_film(brief: str, out: str, *, width: int, height: int, seconds: float, fps: int = 24, seed=None, platform: str = "",
                  script: Optional[list] = None, voice: Any = False, name: str = "", topic: str = "", mood: str = "", style: str = "",
                  bpm=None, song: Optional[str] = None, audio: bool = True, lighting: str = "", move: str = "",
                  pictures: Optional[list] = None, posts: Optional[list] = None, change: str = "",
                  logo: Optional[str] = None, color: str = "", finish: str = "", presenter: Any = None, presenter_at: str = "",
                  clips: Optional[list] = None, lyrics: Optional[str] = None, whole: bool = False,
                  timeline: Optional[dict] = None, edits: Any = None, reference: Optional[str] = None,
                  clip: Optional[dict] = None) -> Optional[dict]:
    """A finished film in ``out``, or None when the caller should make it the older way.

    ``script`` keeps its words exactly; without one the model writes them. ``voice`` speaks them (True, or a voice's name).
    ``song`` is the customer's own: the film takes its best stretch and cuts on its beat; with ``whole`` it is the whole song, made in
    chapters, and so is a ``script`` of more than a minute. ``finish`` names a look (``noir``, ``vhs`` ...), ``presenter`` a drawn person who
    speaks the words, ``clips`` are the customer's own film, ``reference`` is a film whose pace of cutting this one takes. ``timeline`` with ``edits`` makes a finished film again with pieces changed.
    ``clip`` asks for one shot instead of a film (see ``one_shot``): no cuts, no words on it, no card, the sound of what is seen.
    """
    model = active()
    lines = [str(line)[:400] for line in script if str(line).strip()][:400] if script else None
    shot = one_shot(clip)
    long = not shot and (bool(whole and song) or (lines is not None and sum(len(line.split()) for line in lines) > 150))
    if model is None or not directs() or (clip is not None and not shot):
        return None
    if not shot and (not str(brief or "").strip() or not (long or 4 <= float(seconds) <= 120)):
        return None
    if shot and "extend" not in shot and "prompt" not in shot and "image_file" not in shot and "first_file" not in shot:
        return None
    if shot and "seconds" not in shot and "extend" not in shot:
        shot["seconds"] = max(2.0, min(20.0, float(seconds or 8)))
    cores = _cores()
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
             "presenter": (str(presenter).strip().lower()[:20] if isinstance(presenter, str) and presenter.strip() else True) if presenter else None,
             "clips": [str(clip) for clip in clips][:24] if clips else None, "lyrics": str(lyrics)[:20000] if lyrics else None,
             "whole": True if whole and song else None, "timeline": timeline if isinstance(timeline, dict) else None,
             "edits": edits if isinstance(edits, (list, dict)) and edits else None, "reference_file": reference or None,
             "clip": shot}
    try:
        # On two cores a second of finished film takes about seven; the clock is set for a busy server.
        # A long film is as long as its song or its words: half an hour at most.
        length = 1800.0 if long and whole and song else max(60.0, sum(len(line.split()) for line in lines) / 2.2) if long else (160.0 if "extend" in shot else 24.0) if shot else float(seconds)
        info = engine().ask("film", model, timeout=180 + 60 * length / max(1, cores / 2), patience=600,
                            out=str(out), **{k: v for k, v in about.items() if v is not None})
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("film", exc)
        return None
    if not os.path.isfile(out) or os.path.getsize(out) < 1000:
        return None
    _tell("film", {"look": look(), "made": "whole", "shots": info.get("shots"), "lines": info.get("lines"), "bpm": info.get("bpm")})
    from ai_model.generation.awareness import note_trend_use
    note_trend_use("film", (info.get("trends") or {}).get("gave"))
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
          fade_out: float = 0.0) -> Optional[dict]:
    """Drums, bass and melody of a song the model composed, each played alone. Together they are the song again.

    The older way guesses the parts from the finished mix. It stays for songs the model did not make.
    """
    again = (made or {}).get("again")
    if not again or active() is None:
        return None
    import numpy as np
    import wave
    frames, files = int(seconds * sample_rate), {}
    names = ("drums", "bass", "melody") + (("vocals",) if again["ask"].get("vocals") else ())
    ramp = np.ones(frames, np.float32)
    head, tail = min(frames, int(fade_in * sample_rate)), min(frames, int(fade_out * sample_rate))
    if head:
        ramp[:head] *= np.linspace(0, 1, head, dtype=np.float32)
    if tail:
        ramp[-tail:] *= np.linspace(1, 0, tail, dtype=np.float32)
    try:
        with tempfile.TemporaryDirectory(prefix="studio-stems-") as desk:
            parts = {part: str(Path(desk) / part) for part in names}
            engine().ask("stems", Path(again["model"]), timeout=60 + 4 * seconds, patience=60, files=parts, **again["ask"])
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


def words_for(job_id: str, *, lyrics: Optional[str] = None, vocals: bool = False, voice: str = "", flow: str = "") -> None:
    """The words the song of this job is to be sung with (or, with ``vocals`` alone, words the model writes itself)."""
    text = str(lyrics or "").strip()[:6000]
    if not text and not vocals:
        _song_words.pop(job_id, None)
        return
    asked = str(flow or "").strip().lower()
    _song_words[job_id] = {"lyrics": text or None, "vocals": True, "voice": voice_for(voice) if voice else None,
                           "flow": asked if asked in {"rap", "sing"} else None}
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
            info = engine().ask("song", model, timeout=60 + seconds * (3 if ask.get("vocals") else 1), patience=60, out=str(out), **ask)
            samples = _samples(out, sample_rate, frames)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("song", exc)
        return None
    peak = float(np.abs(samples).max())
    if not np.isfinite(peak) or peak < 1e-4:
        return None
    # The same loudest point as the synthesizer had, so that everything after it keeps its levels.
    samples = np.clip(samples * (0.92 / peak), -1, 1).astype(np.float32)
    _tell("music", {k: info.get(k) for k in ("style", "bpm", "key", "chords")})
    info["again"] = {"model": str(model), "ask": {**ask, "gain": info.get("gain")}, "level": 0.92 / peak}
    _compositions[job_id] = info
    while len(_compositions) > 256:
        _compositions.popitem(last=False)
    return samples.reshape(-1), info
