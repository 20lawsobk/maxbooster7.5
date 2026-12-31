"""The creative model in the slot where MaxCore's serving code expects a trained model."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import threading
import time
from typing import Optional

from . import active
from .engine import NotCopy, StudioUnavailable, engine, node_binary

RELEASE = "maxcore-studio"
MODALITIES = ("text", "image", "audio", "video")
_THUMBNAIL = re.compile(r"Generate thumbnail spec for:\s*(.+?)\s*$", re.S)
_CONTROL = re.compile(r"<[A-Z][A-Z0-9_]*>")


def fingerprint(path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class _Encoded(list):
    @property
    def ids(self):
        return list(self)


class Words:
    """The model's own word list, for the few places that ask a model how it reads."""

    def __init__(self, vocab):
        self.vocab = {word: index for index, word in enumerate(vocab)}
        self.vocab_size = len(vocab)

    def encode(self, text):
        found = re.findall(r"[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*|[.,!?:;]", str(text or ""))
        return _Encoded(self.vocab.get(w, self.vocab.get(w.lower(), 0)) for w in found)


class StudioModel:
    """One version of the creative model.

    It writes finished copy from a brief instead of continuing a prompt, so the
    agents call ``write_script``. ``generate`` answers the older callers.
    """

    writes_finished_copy = True
    operational_only = True
    runtime_only = False
    unreleased = True
    inference_backend_exclusive = False
    training_backend_exclusive = False
    modalities = MODALITIES
    languages = ("en",)

    def __init__(self, path, report: Optional[dict] = None):
        from ai_model.generation.live_serving import LiveModelUnavailable
        self._unavailable = LiveModelUnavailable
        self.path = Path(path).resolve()
        document = json.loads(self.path.read_text(encoding="utf-8"))
        if set("dHLFT") - set(document) or not document.get("vocab") or not document.get("w"):
            raise ValueError("Not a creative model file")
        self.checkpoint_sha256 = fingerprint(self.path)
        self.tokenizer = Words(document["vocab"])
        self.max_len = int(document["T"])
        self.shape = {"width": document["d"], "layers": document["L"], "heads": document["H"],
                      "context": document["T"], "vocabulary": len(document["vocab"])}
        self.parameters = sum(_size(shape) for shape, _data, _scale in document["w"].values())
        self.report = report or {}
        self.loaded_at = time.time()

    def check(self) -> dict:
        """Let it do one of everything. A version that cannot is never served."""
        result = engine().ask("exam", self.path, timeout=180, patience=60)
        if result.get("passed") is not True:
            raise ValueError(f"The creative model failed its practical exam: {result}")
        return result

    def continues(self, checkpoint: str) -> bool:
        """Work planned with an earlier version is finished with this one."""
        from .training import known_checkpoints
        return checkpoint == self.checkpoint_sha256 or checkpoint in known_checkpoints()

    def status(self) -> dict:
        return {
            "checkpoint_sha256": self.checkpoint_sha256, "active": RELEASE,
            "candidate_quality": "owner_supplied_trained_model",
            "backend_exclusive": "not_applicable", "backend_scope": "maxcore-studio-javascript",
            "operational_only": True, "trained_checkpoint_loaded": True, "parameters": self.parameters,
            "modalities": list(self.modalities), "languages": list(self.languages), "max_len": self.max_len,
            "run_id": self.report.get("run_id") or "shipped", "loaded_at": self.loaded_at,
        }

    # ── Texts ────────────────────────────────────────────────────────────────
    def write_script(self, *, idea, platform="", goal="", tone="", genre="", length="optimal", variant=0, seed=0, known="",
                     stage="", after="", avoid="", day=None, release="", trends=None) -> dict:
        """An opening line, a body and a request to the reader that belong together, for a platform and a goal.

        In a campaign, ``stage`` is this post's place in the rollout (announce, tease, story, snippet, lyric,
        process, follow, countdown, release, thanks, react, discuss, discover), ``after`` the stage of the post
        before it, ``avoid`` the text of the earlier posts, ``day`` the planned day counted from release day and
        ``release`` that day as YYYY-MM-DD. ``trends`` are the posts of the current report: the words that several of
        them share are a little more likely, and ``leaned`` in the answer names those that were written. NotCopy when
        no text to post is wanted.
        """
        return engine().ask("script", self.path, timeout=20, patience=3, idea=str(idea or "")[:2000],
                            platform=str(platform or "")[:60], goal=str(goal or "")[:300],
                            tone=str(tone or "")[:100], genre=str(genre or "")[:100], length=length, variant=int(variant or 0),
                            seed=str(seed), known=str(known or "")[:2000], stage=str(stage or "")[:20],
                            after=str(after or "")[:20], avoid=str(avoid or "")[-8000:],
                            day=day if isinstance(day, int) and not isinstance(day, bool) else None,
                            release=str(release or "")[:10], trends=trends or None)

    @property
    def writes_ads(self) -> bool:
        """Versions from before the ad lessons write plain scripts instead."""
        return "@paid" in self.tokenizer.vocab

    def write_ad(self, *, idea, platform="", goal="", tone="", variant=0, count=0, seed=0, known="", offer="", fact="", until="",
                 angles=None, results=None, trends=None) -> dict:
        """One ad of a set: headline, opening, body and request, on an angle of its own.

        ``results`` are the account's own measured ads ({angle, platform, goal, impressions, clicks, engagements,
        conversions}). The more they say, the more the set leans toward the angles that worked; untried angles keep
        their turn. ``offer``, ``fact`` and ``until`` are the customer's own and open the angles that need them.
        """
        rows = [{key: row.get(key) for key in ("angle", "platform", "goal", "impressions", "clicks", "engagements", "conversions")}
                for row in (results or []) if isinstance(row, dict) and row.get("angle")][:500]
        return engine().ask("ad", self.path, timeout=25, patience=3, idea=str(idea or "")[:2000], platform=str(platform or "")[:60],
                            goal=str(goal or "")[:300], tone=str(tone or "")[:100], variant=int(variant or 0), count=int(count or 0),
                            seed=str(seed), known=str(known or "")[:2000], offer=str(offer or "")[:120], fact=str(fact or "")[:120],
                            until=str(until or "")[:120], angles=[str(a)[:20] for a in (angles or [])][:11], results=rows, trends=trends or None)

    def write_song(self, *, mood="", part="song", seed=0) -> str:
        return engine().ask("words", self.path, timeout=30, patience=8, mood=str(mood or "")[:200], part=part, seed=str(seed))["text"]

    def describe_picture(self, idea, seed=0) -> str:
        plan = engine().ask("plan", self.path, timeout=15, patience=8, idea=str(idea or "")[:600], seed=str(seed))
        scene = plan.get("object") if plan.get("scene") == "object" and plan.get("object") else plan["scene"]
        return f"{plan['mood'].capitalize()} {scene} scene{' at ' + plan['time'] if plan.get('time') else ''} for {str(idea).strip()[:160]}"

    def generate(self, prompt, max_new_tokens=80, seed=None, **_sampling) -> str:
        text, seed = str(prompt or ""), 0 if seed is None else seed
        try:
            picture = _THUMBNAIL.search(text)
            if picture:
                return self.describe_picture(picture.group(1), seed)
            brief = _CONTROL.sub(" ", text).strip().splitlines()
            made = self.write_script(idea=brief[-1] if brief else "music", seed=seed)
        except StudioUnavailable as exc:
            raise self._unavailable(str(exc)) from exc
        return f"<STAGE_HOOK> {made['hook']} <STAGE_BODY> {made['body']} <STAGE_CTA> {made['cta'] or 'Tell us what you think.'}"

    def generate_batch(self, prompts, max_new_tokens=80, **sampling):
        return [self.generate(prompt, max_new_tokens, **sampling) for prompt in prompts]


def _size(shape) -> int:
    total = 1
    for side in shape:
        total *= int(side)
    return total


def studio_of(model) -> Optional[StudioModel]:
    """The creative model behind a serving object, if that is what serves."""
    try:
        return model if getattr(model, "writes_finished_copy", False) is True else None
    except Exception:
        # The serving slot is empty; it says so by raising on every attribute.
        return None


_current: Optional[StudioModel] = None
_current_lock = threading.Lock()


def set_current(model: Optional[StudioModel]) -> None:
    global _current
    with _current_lock:
        _current = model


def current() -> Optional[StudioModel]:
    return _current if active() is not None else None


def makes(modality: str) -> bool:
    """Whether the installed creative model makes this kind of work itself."""
    model = current()
    return model is not None and modality in model.modalities


def health() -> dict:
    model = current()
    from . import supply
    return {"installed": model is not None, "node": node_binary() is not None, "camera_supply": supply.status(),
            **({"model": model.status(), "engine": engine().status()} if model else {})}


__all__ = ["NotCopy", "StudioModel", "StudioUnavailable", "current", "health", "set_current", "studio_of"]
