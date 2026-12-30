"""Pictures, moving scenes and music from the creative model for MaxCore's renderers.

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
from .engine import StudioUnavailable, engine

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


def background(idea: str, width: int, height: int, *, seed=None, style: str = "", mood: str = "", title: str = ""):
    """A painted scene as height x width x 3 pixels, and what is on it."""
    model = active()
    if model is None:
        return None
    import numpy as np
    # Painting at most 1080 points wide keeps big covers quick; the picture is soft enough to enlarge.
    scale = min(1.0, 1080 / max(1, min(width, height)))
    w, h = max(64, round(width * scale)), max(64, round(height * scale))
    try:
        with tempfile.TemporaryDirectory(prefix="studio-picture-") as folder:
            out = Path(folder) / "pixels"
            info = engine().ask("picture", model, timeout=60, patience=30, idea=str(idea)[:600], style=str(style)[:200],
                                mood=str(mood)[:100], title=title, width=w, height=h,
                                seed=_seed(idea if seed is None else seed), out=str(out))
            pixels = np.frombuffer(out.read_bytes(), np.uint8).reshape(h, w, 3)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("picture", exc)
        return None
    if (w, h) != (width, height):
        from PIL import Image
        pixels = np.asarray(Image.fromarray(pixels, "RGB").resize((width, height), Image.LANCZOS))
    _tell("picture", {k: info.get(k) for k in ("scene", "mood", "time", "object", "matched")})
    return pixels, info


def moving_scene(idea: str, seconds: float, width: int, height: int, fps: int, out: str, *,
                 index: int = 0, count: int = 1, seed=None, style: str = "", mood: str = "") -> Optional[dict]:
    """One silent shot in ``out``. All shots with the same idea and seed show the same world."""
    model = active()
    if model is None or seconds <= 0:
        return None
    small = max(360, min(720, 135 * max(2, os.cpu_count() or 2)))
    scale = min(1.0, small / max(1, min(width, height)))
    w, h = max(64, int(width * scale) & ~1), max(64, int(height * scale) & ~1)
    try:
        info = engine().ask("shot", model, timeout=60 + 12 * seconds * (w * h) / 230400, patience=120, idea=str(idea)[:600],
                            style=str(style)[:200], mood=str(mood)[:100], seconds=seconds, width=w, height=h, fps=fps,
                            index=index, count=count, seed=_seed(idea if seed is None else seed), out=str(out))
    except (StudioUnavailable, OSError) as exc:
        _failed("moving scene", exc)
        return None
    if not os.path.isfile(out) or not os.path.getsize(out):
        return None
    _tell("film", {"scene": info.get("scene"), "mood": info.get("mood"), "matched": info.get("matched")})
    return info


_compositions: "OrderedDict[str, dict]" = OrderedDict()


def composition(job_id: str) -> Optional[dict]:
    """What the model composed for this job, if it did."""
    return _compositions.get(job_id)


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
    try:
        with tempfile.TemporaryDirectory(prefix="studio-song-") as folder:
            out = Path(folder) / "samples"
            info = engine().ask("song", model, timeout=60 + seconds, patience=60, genre=genre or "", mood=(mood or "")[:600],
                                bpm=float(bpm), key=key or "", seconds=frames / sample_rate + 2 / RATE, part=part,
                                arrangement=arrangement, seed=_seed(job_id), out=str(out))
            samples = np.fromfile(out, np.float32).reshape(-1, 2)
    except (StudioUnavailable, OSError, ValueError) as exc:
        _failed("song", exc)
        return None
    if sample_rate != RATE:
        from math import gcd
        from scipy.signal import resample_poly
        share = gcd(int(sample_rate), RATE)
        samples = resample_poly(samples, sample_rate // share, RATE // share, axis=0).astype(np.float32)
    if len(samples) < frames:
        samples = np.concatenate([samples, np.zeros((frames - len(samples), 2), np.float32)])
    samples = np.ascontiguousarray(samples[:frames])
    peak = float(np.abs(samples).max())
    if not np.isfinite(peak) or peak < 1e-4:
        return None
    # The same loudest point as the synthesizer had, so that everything after it keeps its levels.
    samples = np.clip(samples * (0.92 / peak), -1, 1).astype(np.float32)
    _tell("music", {k: info.get(k) for k in ("style", "bpm", "key", "chords")})
    _compositions[job_id] = info
    while len(_compositions) > 256:
        _compositions.popitem(last=False)
    return samples.reshape(-1), info
