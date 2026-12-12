"""Self-optimizing policy for the MaxCore script engine.

The optimizer closes a small loop:

1. pick a creative arm (length, CTA strength, framing) with UCB1;
2. generate one candidate per arm in the request;
3. score every completed candidate with a deterministic critic;
4. serve the best candidate;
5. learn from the critic score, and later from real outcome feedback.

It never copies awareness source text. It does not change model weights. The
policy is a bounded record of MaxCore-authored scripts, so the whole state can
be inspected and removed without touching the training corpus.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Optional

OPTIMIZER_VERSION = "maxcore-script-optimizer-v1"
MAX_CANDIDATES = 4
DEFAULT_STATE_FILE = "script_optimizer.json"


@dataclass(frozen=True)
class CreativeArm:
    """One fixed generation profile the policy can choose."""

    name: str
    caption_length: str
    cta_strength: str
    variant_idx: int
    description: str = ""


ARMS: tuple[CreativeArm, ...] = (
    CreativeArm("balanced", "optimal", "medium", 0, "current default framing"),
    CreativeArm("punchy", "short", "strong", 1, "short body, direct CTA"),
    CreativeArm("warm", "optimal", "soft", 2, "context-led body, low-pressure CTA"),
    CreativeArm("detailed", "long", "medium", 1, "long body, measured CTA"),
    CreativeArm("direct", "short", "medium", 2, "short body, measured CTA"),
)
_ARM_BY_NAME = {arm.name: arm for arm in ARMS}


@dataclass(frozen=True)
class ScriptCritique:
    score: float
    components: dict[str, float]
    reasons: list[str]
    metrics: dict[str, float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "score": self.score,
            "components": dict(self.components),
            "reasons": list(self.reasons),
            "metrics": dict(self.metrics),
        }


_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'’-]*")
_ACTION_VERBS = frozenset(
    "save share stream listen comment follow subscribe tell leave quote reply "
    "repost tag send play watch join get download".split()
)
_FILLER_OPENERS = (
    "check out", "checkout", "listen up", "hey ", "introducing",
    "here's", "guess what", "look at",
)
_PLATFORM_ACTIONS = {
    "instagram": {"save", "share", "comment", "tag"},
    "instagram_reels": {"share", "save", "comment"},
    "tiktok": {"comment", "share", "duet", "stitch", "save"},
    "youtube": {"subscribe", "comment", "share", "watch"},
    "youtube_shorts": {"subscribe", "comment", "share"},
    "x": {"repost", "quote", "reply", "share"},
    "twitter": {"repost", "quote", "reply", "share"},
    "facebook": {"share", "comment", "follow"},
    "linkedin": {"share", "comment", "follow"},
    "threads": {"reply", "repost", "share"},
    "google_business": {"listen", "visit", "call", "share"},
}
_PLATFORM_CTA = {
    "instagram": "Save this and share the part you connect with.",
    "tiktok": "Tell us which moment you would replay.",
    "youtube": "Leave your first reaction in the comments.",
    "x": "Quote-post the moment that stays with you.",
    "twitter": "Quote-post the moment that stays with you.",
    "facebook": "Share it with someone who would connect with the sound.",
    "linkedin": "Share the musical idea and the process behind it.",
    "threads": "Reply with the detail that stood out.",
    "google_business": "Listen and let us know what you think.",
}
_CONCRETE_WORDS = frozenset(
    "studio stage room street night city first last live record track mix "
    "voice crowd lights door window morning midnight".split()
)
_STOPWORDS = frozenset(
    "the and for with that this from your you are was were what when where "
    "who how why into out over under about after before they them their there "
    "here its it's has have had not but can could would should will just "
    "more most very much many some any all one two new now today".split()
)
_BODY_TARGET = {
    "short": (30, 280),
    "optimal": (80, 560),
    "long": (200, 1100),
}
_SENTENCE_TARGET = {
    "short": (1, 4),
    "optimal": (2, 8),
    "long": (3, 10),
}


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def _tokens(text: str) -> list[str]:
    return [word.lower() for word in _WORD_RE.findall(text or "")]


def _sentence_count(text: str) -> int:
    parts = [part for part in re.split(r"[.!?]+", text or "") if part.strip()]
    return max(1, len(parts))


def _emoji_count(text: str) -> int:
    return sum(
        1
        for char in text or ""
        if 0x1F300 <= ord(char) <= 0x1FAFF or 0x2600 <= ord(char) <= 0x27BF
    )


def _max_trigram_repeat(tokens: list[str]) -> int:
    if len(tokens) < 3:
        return 0
    counts: dict[tuple[str, str, str], int] = {}
    for index in range(len(tokens) - 2):
        row = (tokens[index], tokens[index + 1], tokens[index + 2])
        counts[row] = counts.get(row, 0) + 1
    return max(counts.values(), default=0)


def _visible_awareness(text: str) -> str:
    lines: list[str] = []
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("==="):
            continue
        if stripped.upper().startswith("[CONTROL_"):
            continue
        stripped = re.sub(
            r"^\[(HIGH|MED|MEDIUM|LOW)\]\s*", "", stripped, flags=re.IGNORECASE
        )
        stripped = re.sub(r"^[•↳\-*]\s*", "", stripped)
        if stripped:
            lines.append(stripped)
    return " ".join(lines)


def _idea_key(idea: str) -> str:
    for word in _tokens(idea):
        if len(word) >= 4 and word not in _STOPWORDS:
            return word
    return ""


def _lost(reasons: list[tuple[float, str]], points: float, reason: str) -> None:
    if points > 0:
        reasons.append((points, reason))


def critique_script(
    hook: str,
    body: str,
    cta: str,
    *,
    idea: str = "",
    platform: str = "",
    goal: str = "",
    tone: str = "",
    genre: str = "",
    caption_length: str = "optimal",
    awareness: str = "",
) -> ScriptCritique:
    """Score one script from 0 to 100 with explicit, repeatable rules."""
    hook = str(hook or "").strip()
    body = str(body or "").strip()
    cta = str(cta or "").strip()
    visible = _visible_awareness(awareness)
    visible_tokens = {
        token for token in _tokens(visible)
        if len(token) >= 4 and token not in _STOPWORDS
    }
    script_tokens = _tokens(" ".join((hook, body, cta)))
    script_set = set(script_tokens)
    idea_key = _idea_key(idea)
    genre_tokens = set(_tokens(genre))
    tone_tokens = set(_tokens(tone))
    platform_key = (platform or "").strip().lower()
    reasons: list[tuple[float, str]] = []

    # ---- hook (25) --------------------------------------------------------
    hook_lower = hook.lower()
    hook_words = _tokens(hook)
    hook_score = 8.0
    if 20 <= len(hook) <= 140:
        hook_score += 4
    else:
        _lost(reasons, 4, "hook is outside the readable length range")
    if idea_key and idea_key in hook_lower:
        hook_score += 4
    else:
        _lost(reasons, 4, "hook does not name the idea")
    if 4 <= len(hook_words) <= 24:
        hook_score += 3
    else:
        _lost(reasons, 3, "hook is too short or too long")
    if (
        "?" in hook
        or re.search(r"\d", hook)
        or bool(set(hook_words) & _CONCRETE_WORDS)
    ):
        hook_score += 3
    else:
        _lost(reasons, 3, "hook has no concrete detail")
    if not hook_lower.startswith(_FILLER_OPENERS):
        hook_score += 3
    else:
        _lost(reasons, 3, "hook opens with filler")
    letters = [char for char in hook if char.isalpha()]
    if len(letters) > 12 and sum(1 for char in letters if char.isupper()) / len(letters) > 0.7:
        hook_score -= 5
        _lost(reasons, 5, "hook is mostly capitals")
    emoji = _emoji_count(hook)
    if emoji > 2:
        hook_score -= 1.5 * min(3, emoji - 2)
        _lost(reasons, 1.5 * min(3, emoji - 2), "hook has too many emoji")
    if "<STAGE_" in hook or "CONTROL_" in hook:
        hook_score -= 20
        _lost(reasons, 20, "hook contains generation controls")
    hook_score = _clamp(hook_score, 0, 25)

    # ---- body (30) --------------------------------------------------------
    body_lower = body.lower()
    body_tokens = _tokens(body)
    low, high = _BODY_TARGET.get(caption_length, _BODY_TARGET["optimal"])
    body_score = 10.0
    if low <= len(body) <= high:
        body_score += 6
    elif len(body) >= low * 0.6 and len(body) <= high * 1.5:
        body_score += 3
        _lost(reasons, 3, "body is near the edge of the requested length")
    else:
        _lost(reasons, 6, "body is outside the requested length range")
    grounded = bool(idea_key and idea_key in body_lower) or bool(
        (genre_tokens | tone_tokens) & set(body_tokens)
    )
    if grounded:
        body_score += 5
    else:
        _lost(reasons, 5, "body does not mention the idea, genre, or tone")
    sentences = _sentence_count(body)
    sentence_low, sentence_high = _SENTENCE_TARGET.get(
        caption_length, _SENTENCE_TARGET["optimal"]
    )
    if sentence_low <= sentences <= sentence_high:
        body_score += 4
    else:
        _lost(reasons, 4, "body sentence count does not fit the length")
    if _max_trigram_repeat(body_tokens) <= 2:
        body_score += 3
    else:
        _lost(reasons, 3, "body repeats the same phrase")
    if re.search(r"\d", body) or bool(set(body_tokens) & _CONCRETE_WORDS):
        body_score += 2
    else:
        _lost(reasons, 2, "body has no concrete detail")
    copied = any(
        len(line.strip()) >= 30 and line.strip().lower() in body_lower
        for line in visible.splitlines()
    )
    if copied:
        body_score -= 15
        _lost(reasons, 15, "body copies live context text")
    if "<STAGE_" in body or "CONTROL_" in body:
        body_score -= 20
        _lost(reasons, 20, "body contains generation controls")
    body_score = _clamp(body_score, 0, 30)

    # ---- CTA (20) ---------------------------------------------------------
    cta_lower = cta.lower()
    cta_tokens = _tokens(cta)
    cta_score = 6.0
    if cta_tokens and cta_tokens[0] in _ACTION_VERBS:
        cta_score += 6
    else:
        _lost(reasons, 6, "CTA has no clear action verb")
    if 10 <= len(cta) <= 190:
        cta_score += 4
    else:
        _lost(reasons, 4, "CTA is too short or too long")
    platform_actions = _PLATFORM_ACTIONS.get(platform_key, set())
    if platform_actions & set(cta_tokens):
        cta_score += 2
    else:
        _lost(reasons, 2, "CTA does not match the platform")
    if _emoji_count(cta) <= 1:
        cta_score += 1
    if _PLATFORM_CTA.get(platform_key, "").lower() == cta_lower:
        cta_score += 1
    generic = (
        cta_lower in {"check it out", "link in bio", "listen now", "stream now"}
        or cta_lower.startswith("check it out")
    )
    if generic:
        cta_score -= 4
        _lost(reasons, 4, "CTA is generic")
    if "<STAGE_" in cta or "CONTROL_" in cta:
        cta_score -= 20
        _lost(reasons, 20, "CTA contains generation controls")
    cta_score = _clamp(cta_score, 0, 20)

    # ---- readability (15) -------------------------------------------------
    text = " ".join((hook, body, cta))
    sentences = _sentence_count(text)
    average_sentence = len(_tokens(text)) / sentences
    readability = 15.0
    if average_sentence > 26:
        readability -= 4
        _lost(reasons, 4, "sentences are long")
    if average_sentence > 32:
        readability -= 4
        _lost(reasons, 4, "sentences are very long")
    words = _tokens(text)
    if words and sum(1 for word in words if len(word) > 11) / len(words) > 0.18:
        readability -= 3
        _lost(reasons, 3, "many long words reduce readability")
    if "!!" in text or "??" in text:
        readability -= 2
        _lost(reasons, 2, "repeated punctuation")
    readability = _clamp(readability, 0, 15)

    # ---- awareness fit (10) ----------------------------------------------
    awareness_score = 6.0
    if visible_tokens:
        overlap = len(visible_tokens & script_set)
        if overlap == 0:
            awareness_score = 3
            _lost(reasons, 7, "script does not use the live context")
        elif overlap == 1:
            awareness_score = 6
        elif overlap == 2:
            awareness_score = 8
        elif overlap <= 6:
            awareness_score = 10
        else:
            awareness_score = 4
            _lost(reasons, 6, "script repeats too much live context vocabulary")
    if copied:
        awareness_score = 0
    awareness_score = _clamp(awareness_score, 0, 10)

    components = {
        "hook": round(hook_score, 1),
        "body": round(body_score, 1),
        "cta": round(cta_score, 1),
        "readability": round(readability, 1),
        "awareness": round(awareness_score, 1),
    }
    total = round(_clamp(sum(components.values()), 0, 100), 1)
    reasons.sort(key=lambda row: -row[0])
    return ScriptCritique(
        score=total,
        components=components,
        reasons=[reason for _, reason in reasons[:4]],
        metrics={
            "hook_chars": len(hook),
            "body_chars": len(body),
            "cta_chars": len(cta),
            "words": len(words),
            "sentences": sentences,
            "emoji": _emoji_count(text),
            "awareness_overlap": len(visible_tokens & script_set),
        },
    )


def critique_content(
    content: Mapping[str, Any],
    request: Mapping[str, Any],
) -> ScriptCritique:
    """Score a text script from its engine content and request context."""
    return critique_script(
        str(content.get("hook", "")),
        str(content.get("body", "")),
        str(content.get("cta", "")),
        idea=str(request.get("idea", "")),
        platform=str(request.get("platform", "")),
        goal=str(request.get("goal", "")),
        tone=str(request.get("tone", "")),
        genre=str(request.get("genre", "")),
        caption_length=str(request.get("caption_length", "optimal")),
        awareness=str(request.get("awareness", "")),
    )


def _feedback_signal(raw: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise ValueError("feedback must be an object")
    signal: dict[str, Any] = {}
    for key in (
        "impressions", "likes", "comments", "shares", "saves",
        "clicks", "conversions",
    ):
        value = raw.get(key, 0)
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not math.isfinite(float(value))
            or float(value) < 0
        ):
            raise ValueError(f"{key} must be a non-negative number")
        signal[key] = int(min(float(value), 1_000_000_000))
    return signal


def feedback_reward(signal: Mapping[str, Any]) -> float:
    """Map real outcome counts to a bounded reward in [0, 1].

    The weights are a product choice, not a causal estimate. The reward
    rewards engagement, clicks, and conversions at a 5:3:2 ratio. It has no
    spend or ROAS term because promotion runs through connected profiles.
    """
    impressions = float(signal.get("impressions", 0) or 0)
    likes = float(signal.get("likes", 0) or 0)
    comments = float(signal.get("comments", 0) or 0)
    shares = float(signal.get("shares", 0) or 0)
    saves = float(signal.get("saves", 0) or 0)
    clicks = float(signal.get("clicks", 0) or 0)
    conversions = float(signal.get("conversions", 0) or 0)
    engagement = 0.0
    if impressions > 0:
        rate = (likes + 2 * comments + 3 * shares + 3 * saves) / impressions
        click_rate = clicks / impressions
        conversion_rate = conversions / clicks if clicks > 0 else 0.0
        engagement = (
            0.5 * min(rate / 0.10, 1.0)
            + 0.3 * min(click_rate / 0.05, 1.0)
            + 0.2 * min(conversion_rate / 0.10, 1.0)
        )
    return round(_clamp(engagement, 0, 1), 4)


def _record_reward(record: Mapping[str, Any]) -> float:
    reward = record.get("reward")
    if isinstance(reward, (int, float)) and not isinstance(reward, bool):
        return _clamp(float(reward), 0, 1)
    score = record.get("score")
    if isinstance(score, (int, float)) and not isinstance(score, bool):
        return _clamp(float(score) / 100.0, 0, 1)
    return 0.0


def _valid_record(record: Any) -> bool:
    if not isinstance(record, dict):
        return False
    if not isinstance(record.get("id"), str) or not record["id"]:
        return False
    if record.get("arm") not in _ARM_BY_NAME:
        return False
    score = record.get("score")
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return False
    if not math.isfinite(float(score)) or not 0 <= float(score) <= 100:
        return False
    return True


class ScriptOptimizer:
    """Bounded UCB1 policy over the creative arms."""

    def __init__(
        self,
        state_path: Optional[str | Path] = None,
        *,
        max_records: int = 300,
        exploration: float = 1.414,
    ) -> None:
        self._path: Optional[Path] = Path(state_path) if state_path else None
        self._max_records = max(20, int(max_records))
        self._exploration = max(0.0, float(exploration))
        self._lock = threading.RLock()
        self._records: list[dict[str, Any]] = []
        self._candidates_total = 0
        self._last_error = ""
        if self._path is not None and self._path.exists() and self._path.is_symlink():
            self._last_error = "state path is a symlink; policy is in memory only"
            self._path = None
        if self._path is not None:
            self._load()

    # -- public API ---------------------------------------------------------

    def plan(self, count: int = 1) -> list[CreativeArm]:
        """Return distinct arms, untried first, then by UCB1."""
        with self._lock:
            requested = max(1, min(MAX_CANDIDATES, int(count)))
            records = self._records[-self._max_records:]
            total = sum(
                1 for record in records
                if isinstance(record.get("score"), (int, float))
            )
            ranked: list[tuple[float, float, int, CreativeArm]] = []
            for index, arm in enumerate(ARMS):
                rows = [record for record in records if record.get("arm") == arm.name]
                pulls = len(rows)
                mean = (
                    sum(_record_reward(record) for record in rows) / pulls
                    if pulls else 0.0
                )
                if pulls == 0:
                    bonus = float("inf")
                else:
                    bonus = self._exploration * math.sqrt(
                        math.log(max(2, total + 1)) / pulls
                    )
                ranked.append((bonus, mean, index, arm))
            ranked.sort(key=lambda row: (-row[0], -row[1], row[2]))
            return [row[3] for row in ranked[:requested]]

    def observe(self, candidates: list[Mapping[str, Any]]) -> int:
        """Record completed candidates. Bad rows are ignored, never fatal."""
        with self._lock:
            known = {record["id"] for record in self._records}
            added = 0
            for row in candidates or []:
                if not isinstance(row, Mapping):
                    continue
                arm = str(row.get("arm", ""))
                if arm not in _ARM_BY_NAME:
                    continue
                score = row.get("score")
                if (
                    isinstance(score, bool)
                    or not isinstance(score, (int, float))
                    or not math.isfinite(float(score))
                ):
                    continue
                candidate_id = str(row.get("id") or f"sc_{uuid.uuid4().hex}")
                if candidate_id in known:
                    continue
                record = {
                    "id": candidate_id,
                    "arm": arm,
                    "score": round(_clamp(float(score), 0, 100), 1),
                    "created_at": time.time(),
                    "platform": str(row.get("platform", ""))[:40],
                    "goal": str(row.get("goal", ""))[:60],
                    "tone": str(row.get("tone", ""))[:40],
                    "genre": str(row.get("genre", ""))[:60],
                    "feedback": None,
                    "reward": None,
                }
                self._records.append(record)
                known.add(candidate_id)
                added += 1
            if added:
                self._candidates_total += added
                self._records = self._records[-self._max_records:]
                self._save()
            return added

    def feedback(self, script_id: str, raw: Mapping[str, Any]) -> dict[str, Any]:
        """Attach one real outcome to one served candidate."""
        with self._lock:
            record = next(
                (row for row in self._records if row.get("id") == script_id),
                None,
            )
            if record is None:
                raise KeyError(script_id)
            signal = _feedback_signal(raw)
            reward = feedback_reward(signal)
            record["feedback"] = signal
            record["reward"] = round(
                0.5 * (float(record["score"]) / 100.0) + 0.5 * reward, 4
            )
            self._save()
            stats = next(
                row for row in self._arm_status() if row["name"] == record["arm"]
            )
            return {
                "script_id": script_id,
                "arm": record["arm"],
                "score": record["score"],
                "feedback_reward": reward,
                "reward": record["reward"],
                "pulls": stats["pulls"],
                "mean_reward": stats["mean_reward"],
                "persisted": not self._last_error,
            }

    def status(self) -> dict[str, Any]:
        with self._lock:
            scores = [float(record["score"]) for record in self._records]
            return {
                "engine": OPTIMIZER_VERSION,
                "enabled": True,
                "policy": "ucb1",
                "state_path": str(self._path) if self._path is not None else None,
                "state_persisted": self._path is not None and not self._last_error,
                "last_error": self._last_error or None,
                "window_records": len(self._records),
                "candidates_total": self._candidates_total,
                "feedback_total": sum(
                    1 for record in self._records
                    if record.get("feedback") is not None
                ),
                "mean_score": round(sum(scores) / len(scores), 1) if scores else 0.0,
                "best_score": round(max(scores), 1) if scores else 0.0,
                "recent_scores": [round(score, 1) for score in scores[-8:]],
                "arms": self._arm_status(),
            }

    # -- internals ----------------------------------------------------------

    def _arm_status(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for arm in ARMS:
            records = [record for record in self._records if record.get("arm") == arm.name]
            pulls = len(records)
            mean = (
                sum(_record_reward(record) for record in records) / pulls
                if pulls else 0.0
            )
            rows.append({
                "name": arm.name,
                "caption_length": arm.caption_length,
                "cta_strength": arm.cta_strength,
                "variant_idx": arm.variant_idx,
                "description": arm.description,
                "pulls": pulls,
                "mean_reward": round(mean, 4),
                "feedback": sum(
                    1 for record in records
                    if record.get("feedback") is not None
                ),
            })
        return rows

    def _load(self) -> None:
        assert self._path is not None
        if not self._path.exists():
            return
        try:
            payload = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            self._last_error = f"state load failed: {type(exc).__name__}"
            return
        records = payload.get("records") if isinstance(payload, dict) else None
        if not isinstance(records, list):
            self._last_error = "state load failed: records are missing"
            return
        self._records = [
            record for record in records if _valid_record(record)
        ][-self._max_records:]
        total = payload.get("candidates_total", len(self._records))
        self._candidates_total = (
            int(total) if isinstance(total, int) and total >= 0 else len(self._records)
        )

    def _save(self) -> None:
        if self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if self._path.exists() and self._path.is_symlink():
                raise ValueError("state path is a symlink")
            payload = {
                "schema": OPTIMIZER_VERSION,
                "updated_at": time.time(),
                "candidates_total": self._candidates_total,
                "records": self._records,
            }
            temporary = self._path.with_name(
                f".{self._path.name}.{uuid.uuid4().hex}.tmp"
            )
            descriptor = os.open(
                temporary,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                0o600,
            )
            try:
                with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                    json.dump(
                        payload, stream, ensure_ascii=True,
                        sort_keys=True, separators=(",", ":"),
                    )
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, self._path)
            finally:
                if temporary.exists():
                    temporary.unlink(missing_ok=True)
            self._last_error = ""
        except (OSError, ValueError) as exc:
            self._last_error = f"state save failed: {type(exc).__name__}"
