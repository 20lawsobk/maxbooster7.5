"""
In-house voice-over synthesis for video renders.
=================================================

Turns script text (hook / body / cta) into an intelligible spoken narration
track (no external APIs), then optionally mixes it over a music soundtrack
with the music ducked under the voice.

English is read by a recorded person: the creative model puts the text together
from CC0 recordings (``ai_model/studio``). The local eSpeak NG program reads
every other language, and English too when the model is not installed.

Why this module exists: the ``voiceover`` request flag used to be a silent
no-op — videos "with voice-over" shipped the procedural arpeggio soundtrack,
which users described as "birdcalls instead of words". This is the real
speech path.

Sample-rate discipline (the classic birdcall/chipmunk failure class):
every ffmpeg stage in this module passes an explicit ``-ar`` so the
narration can never be muxed at a different rate than it was synthesized.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Optional

from ai_model.video.ffmpeg_util import run_ffmpeg

_logger = logging.getLogger("voiceover")

# Absolute path → posix_spawn-eligible (same fork-avoidance rationale as
# ffmpeg_util.run_ffmpeg: forking under the in-memory model can EIO/ENOMEM).
ESPEAK_BIN = shutil.which("espeak-ng") or ""

#: The one sample rate every voiceover artifact uses, matching the music
#: renderer's 44100 Hz so amix never resamples one input against the other.
VO_SAMPLE_RATE = 44100

_WPM_DEFAULT = 165  # natural narration pace
_WPM_MIN, _WPM_MAX = 80, 300  # eSpeak stays intelligible in this band
_VOICE_DEFAULT = "en-us"

# eSpeak voice names are language codes with optional variant suffixes, e.g.
# "en-us", "en-gb", "fr", "es-419", "en-us+f3" (female variant 3). Anything
# that doesn't match this shape (shell metacharacters, paths, etc.) falls
# back to the default — never-raise, and never passed to the binary raw.
_VOICE_RE = re.compile(r"^[A-Za-z]{2,10}(?:-[A-Za-z0-9]{1,10}){0,3}(?:\+[A-Za-z0-9]{1,8})?$")


def normalize_voice(voice) -> str:
    """Return a safe eSpeak voice name; invalid input → default (never-raise)."""
    try:
        v = str(voice or "").strip()
        if v and _VOICE_RE.match(v):
            return v
    except Exception:  # noqa: BLE001
        pass
    return _VOICE_DEFAULT


def normalize_wpm(wpm) -> int:
    """Return a speaking pace clamped to the intelligible band; invalid input
    → default (never-raise)."""
    try:
        w = int(float(wpm))
    except (TypeError, ValueError):
        return _WPM_DEFAULT
    if not (_WPM_MIN <= w <= _WPM_MAX):
        return _WPM_DEFAULT
    return w

def _program_voice(name: str) -> str:
    """The narrator program does not know the recorded people; it reads with its own nearest voice."""
    return {"joe": _VOICE_DEFAULT, "mike": _VOICE_DEFAULT, "kathleen": f"{_VOICE_DEFAULT}+f3"}.get(name.lower(), name)


# ── Text cleaning ─────────────────────────────────────────────────────────────

_URL_RE = re.compile(r"https?://\S+")
_TOKEN_RE = re.compile(r"<[A-Za-z_|][A-Za-z0-9_|/]*>")
_HASHTAG_RE = re.compile(r"#\w+")
# Keep letters/digits/basic punctuation the TTS pronounces well; drop emoji
# and decorative symbols which espeak reads out loud ("fire emoji" etc. is
# engine-dependent; safest is removal).
_KEEP_RE = re.compile(r"[^A-Za-z0-9À-ÿ' \n.,!?;:()\-]")


def clean_vo_text(text: str) -> str:
    """Strip everything a narrator should not read aloud (never-raise)."""
    t = text or ""
    t = _TOKEN_RE.sub(" ", t)
    t = _URL_RE.sub(" ", t)
    t = _HASHTAG_RE.sub(" ", t)
    t = t.replace("—", ", ").replace("–", ", ")
    t = _KEEP_RE.sub(" ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


# ── Synthesis ────────────────────────────────────────────────────────────────

def _run_espeak(args: list[str], timeout: float = 60.0) -> int:
    """Spawn espeak-ng with the same posix_spawn-friendly discipline as
    run_ffmpeg (absolute binary, no pipes, close_fds=False)."""
    with tempfile.TemporaryFile() as devnull_like:
        proc = subprocess.run(
            [ESPEAK_BIN] + args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=devnull_like,
            close_fds=False,
            timeout=timeout,
        )
    return proc.returncode


def _recorded_voice(spoken: str, out_path: str, *, voice, wpm: int, pitch: float = 1.0) -> Optional[str]:
    """Read by a recorded person into ``out_path`` (44.1 kHz mono WAV); the voice's name, or None for the narrator program."""
    try:
        import math
        from ai_model.studio import media
        name = media.voice_for(voice)
        if name is None:
            return None
        steps = 12 * math.log2(max(0.5, min(2.0, float(pitch) or 1.0)))
        made = media.speech(spoken, out_path, voice=name, speed=wpm / _WPM_DEFAULT, pitch=max(-6.0, min(6.0, steps)))
        return made["voice"] if made else None
    except Exception as exc:  # noqa: BLE001 - the narrator program is still there
        _logger.warning("[voiceover] recorded voice unavailable: %s", exc)
        return None


def synthesize_voiceover(
    text: str,
    out_path: str,
    sample_rate: int = VO_SAMPLE_RATE,
    wpm: int = _WPM_DEFAULT,
    voice: str = _VOICE_DEFAULT,
    exact_text: bool = False,
) -> bool:
    """Render ``text`` as spoken narration into ``out_path`` (mono WAV at
    ``sample_rate``). Returns True on success, False on any failure (raises
    nothing) — callers fall back to a music-only or silent track.

    ``voice`` and ``wpm`` are normalized here: invalid values silently fall
    back to defaults, so no caller input can break the render.
    """
    asked = voice
    voice = normalize_voice(voice)
    wpm = normalize_wpm(wpm)
    spoken = text.strip() if exact_text else clean_vo_text(text)
    if not spoken:
        return False

    raw_wav = None
    try:
        fd, raw_wav = tempfile.mkstemp(suffix=".vo_raw.wav")
        os.close(fd)
        if _recorded_voice(spoken, raw_wav, voice=asked, wpm=wpm) is None:
            if not ESPEAK_BIN:
                _logger.warning("[voiceover] espeak-ng binary not found — narration skipped")
                return False
            rc = _run_espeak(
                # -a 175: louder narration so the voice clearly leads the mix
                ["-v", _program_voice(voice), "-s", str(int(wpm)), "-a", "175", "-w", raw_wav, "--", spoken],
                timeout=120.0,
            )
            if rc != 0 or not os.path.getsize(raw_wav):
                _logger.warning("[voiceover] espeak-ng failed (rc=%s)", rc)
                return False

        # Resample to the pipeline rate EXPLICITLY (espeak outputs 22050 Hz;
        # muxing that against 44100 Hz music without -ar is exactly the
        # pitch-shift bug class this module guards against).
        result = run_ffmpeg(
            ["ffmpeg", "-y", "-i", raw_wav,
             "-ar", str(int(sample_rate)), "-ac", "1",
             "-sample_fmt", "s16", str(out_path)],
            timeout=60,
        )
        ok = result.returncode == 0 and Path(out_path).exists()
        if not ok:
            _logger.warning(
                "[voiceover] resample failed (rc=%s): %s",
                result.returncode, result.stderr[-200:],
            )
        return ok
    except Exception as exc:  # noqa: BLE001 - voiceover must never break renders
        _logger.warning("[voiceover] synthesis error: %s", exc)
        return False
    finally:
        if raw_wav:
            try:
                os.remove(raw_wav)
            except OSError:
                pass


def mix_voiceover_over_music(
    vo_path: str,
    music_path: str,
    out_path: str,
    duration_sec: float,
    music_gain: float = 0.18,
    sample_rate: int = VO_SAMPLE_RATE,
) -> bool:
    """Duck the music under the narration and write a combined track.
    Never-raise; returns False on failure (caller keeps the music track)."""
    try:
        dur = max(1.0, float(duration_sec or 0) or 1.0)
        result = run_ffmpeg(
            ["ffmpeg", "-y",
             "-i", str(vo_path), "-i", str(music_path),
             "-filter_complex",
             (f"[0:a]aresample={int(sample_rate)},aformat=channel_layouts=stereo,apad,asplit=2[voice][detector];"
              f"[1:a]aresample={int(sample_rate)},apad,volume={music_gain}[music];"
              "[music][detector]sidechaincompress=threshold=0.02:ratio=8:"
              "attack=15:release=350:makeup=1:detection=rms[ducked];"
              "[voice][ducked]amix=inputs=2:duration=longest:normalize=0[aout]"),
             "-map", "[aout]", "-t", f"{dur:.3f}",
             "-ar", str(int(sample_rate)), "-ac", "2",
             str(out_path)],
            timeout=90,
        )
        return result.returncode == 0 and Path(out_path).exists()
    except Exception as exc:  # noqa: BLE001
        _logger.warning("[voiceover] mix error: %s", exc)
        return False


def voiceover_track(
    text: str,
    out_dir: str,
    job_id: str,
    duration_sec: float,
    music_path: Optional[str] = None,
    voice: str = _VOICE_DEFAULT,
    wpm: int = _WPM_DEFAULT,
) -> Optional[str]:
    """High-level entry: synthesize narration for ``text`` and (when a music
    track is supplied) duck the music under it.

    Returns the path of the audio file to mux into the video, or None when
    speech synthesis is unavailable/failed (caller keeps its existing audio).
    Total / never-raise.
    """
    try:
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        vo_wav = out / f"vo_{job_id[:12]}.wav"
        if not synthesize_voiceover(text, str(vo_wav), voice=voice, wpm=wpm):
            return None
        from ..media_contract import require_audio_stream
        spoken_duration = require_audio_stream(str(vo_wav))
        if spoken_duration > duration_sec:
            raise ValueError("Narration exceeds video duration; shorten the script or extend the video")
        if music_path:
            require_audio_stream(music_path)
            mixed = out / f"vomix_{job_id[:12]}.wav"
            if mix_voiceover_over_music(
                str(vo_wav), str(music_path), str(mixed), duration_sec
            ):
                return str(mixed)
            raise RuntimeError("Required narration/music mix failed")
        padded = out / f"vopad_{job_id[:12]}.wav"
        result = run_ffmpeg([
            "ffmpeg", "-y", "-i", str(vo_wav), "-af", "apad",
            "-t", str(float(duration_sec)), str(padded),
        ], timeout=90)
        if result.returncode != 0:
            raise RuntimeError("Narration padding failed")
        require_audio_stream(str(padded), minimum_duration=duration_sec)
        return str(padded)
    except Exception as exc:  # noqa: BLE001
        _logger.warning("[voiceover] track build error: %s", exc)
        return None


class SpeechUnavailable(RuntimeError):
    """The narrator could not produce audio; no silent or musical substitute is used."""


def speak(text: str, *, voice=None, words_per_minute=None, pitch: float = 1.0,
          volume: float = 1.0, max_duration: Optional[float] = None,
          audio_format: str = "wav") -> dict:
    """Return spoken audio bytes for ``text``.

    Pitch and speed are applied by the synthesizer itself, so a deeper voice does
    not also become slower. Raises instead of returning an empty or shorter track.
    """
    spoken = clean_vo_text(text)
    if not spoken:
        raise ValueError("There are no words to read aloud in this text")
    name = normalize_voice(voice)
    speed = normalize_wpm(words_per_minute if words_per_minute is not None else _WPM_DEFAULT)
    tone = int(max(0, min(99, round(50 * float(pitch)))))
    with tempfile.TemporaryDirectory(prefix="maxcore-speech-") as folder:
        raw = os.path.join(folder, "raw.wav")
        person = _recorded_voice(spoken, raw, voice=voice, wpm=speed, pitch=pitch)
        if person is not None:
            name = person
        else:
            if not ESPEAK_BIN:
                raise SpeechUnavailable("The narrator program (espeak-ng) is not installed on this server")
            try:
                name = _program_voice(name)
                code = _run_espeak(["-v", name, "-s", str(speed), "-p", str(tone), "-a", "175",
                                    "-w", raw, "--", spoken], timeout=120.0)
            except (OSError, subprocess.SubprocessError) as exc:
                raise SpeechUnavailable(f"The narrator stopped: {type(exc).__name__}") from exc
            if code != 0 or not os.path.exists(raw) or os.path.getsize(raw) <= 44:
                raise SpeechUnavailable(f"The narrator could not read this text (code {code})")
        final = os.path.join(folder, f"speech.{audio_format}")
        command = ["ffmpeg", "-y", "-i", raw]
        if max_duration:
            command += ["-t", f"{float(max_duration):.3f}"]
        command += ["-af", f"volume={max(0.0, min(2.0, float(volume))):.3f}",
                    "-ar", str(VO_SAMPLE_RATE), "-ac", "1"]
        command += (["-sample_fmt", "s16"] if audio_format == "wav" else ["-b:a", "128k"]) + [final]
        result = run_ffmpeg(command, timeout=90)
        if result.returncode != 0 or not os.path.exists(final):
            raise SpeechUnavailable("The narrator audio could not be finished")
        from ..media_contract import require_audio_stream
        duration = require_audio_stream(final)
        with open(final, "rb") as handle:
            audio = handle.read()
    return {"audio": audio, "duration": round(float(duration), 3),
            "sample_rate": VO_SAMPLE_RATE, "voice": name, "recorded_person": person is not None}
