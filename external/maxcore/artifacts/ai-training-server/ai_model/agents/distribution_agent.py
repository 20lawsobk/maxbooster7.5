from __future__ import annotations
import datetime
import logging
import re
from dataclasses import dataclass
from typing import List, Optional
from ..model.creative_model import CreativeModel

logger = logging.getLogger("distribution_agent")


@dataclass
class DistributionRequest:
    script: str
    platform: str
    goal: str
    awareness: str = ""


@dataclass
class DistributionResponse:
    caption: str
    hashtags: List[str]
    posting_time: str


# ── Static dicts — dead code in normal operation (awareness is always active) ──
# Kept as a true last resort for when awareness is completely absent.

DEFAULT_HASHTAGS = {
    "tiktok":          ["#maxbooster", "#tiktokgrowth", "#fyp", "#viral"],
    "instagram":       ["#maxbooster", "#reels", "#newmusic", "#artist"],
    "youtube":         ["#maxbooster", "#shorts", "#musicvideo", "#newrelease"],
    "facebook":        ["#maxbooster", "#facebookreels", "#newmusic"],
    "twitter":         ["#maxbooster", "#growth", "#NowPlaying"],
    "linkedin":        ["#maxbooster", "#contentstrategy", "#musicindustry"],
    "google_business": ["#maxbooster", "#localbusiness", "#livemusic"],
    "threads":         ["#maxbooster", "#threads", "#newmusic"],
}

BEST_POSTING_TIMES = {
    "tiktok":          "T18:00:00Z",
    "instagram":       "T11:00:00Z",
    "youtube":         "T14:00:00Z",
    "facebook":        "T09:00:00Z",
    "twitter":         "T12:00:00Z",
    "linkedin":        "T08:00:00Z",
    "google_business": "T10:00:00Z",
    "threads":         "T13:00:00Z",
}

# Low-friction CTA closes per platform — appended to the fallback caption when the
# script doesn't already contain a CTA keyword.  One-tap language ("drop a 🔥",
# "save", "tag") scores higher than generic "check it out" closers per the
# content_playbook research.
_FALLBACK_CTAS = {
    "tiktok":          "Drop a 🔥 if this goes hard — link in bio to stream now!",
    "instagram":       "Save this and tag someone who needs to hear it 🎧",
    "youtube":         "Subscribe and hit the bell so you never miss a drop 🔔",
    "facebook":        "Share this with someone who needs to hear it today!",
    "twitter":         "RT if this goes hard — stream link in bio 🎵",
    "linkedin":        "Follow for more music industry insights — share if this resonates.",
    "google_business": "Follow for more live music updates and exclusive drops!",
    "threads":         "Repost if this hits different 🔥 — stream now.",
}

_CTA_KEYWORDS = {
    "click", "follow", "link", "save", "share", "buy", "get", "stream",
    "listen", "subscribe", "comment", "tap", "join", "shop", "watch", "bio",
    "drop a", "tag ", "repost",
}


# ── Awareness parsing ──────────────────────────────────────────────────────────
# Both functions guarantee a non-empty result when `awareness` is non-empty.

def _parse_hashtags_from_awareness(awareness: str, platform: str) -> List[str]:
    """
    Extract hashtags from the awareness context string.
    When no hashtags are present in the text, synthesises them from signal
    keywords so the result is always non-empty when awareness is non-empty.
    """
    if not awareness:
        return []

    plat_lower = platform.lower()
    priority: List[str] = []
    general: List[str] = []
    in_trending = False

    for line in awareness.splitlines():
        stripped = line.strip()

        if "TRENDING TOPICS" in stripped:
            in_trending = True
            continue
        if in_trending:
            if stripped.startswith("==="):
                in_trending = False
            else:
                general.extend(re.findall(r"#\w+", stripped))
            continue

        tags_on_line = re.findall(r"#\w+", stripped)
        if not tags_on_line:
            continue

        if plat_lower in stripped.lower() or "Trending:" in stripped or "Tags:" in stripped:
            priority.extend(tags_on_line)
        else:
            general.extend(tags_on_line)

    seen: set = set()
    result: List[str] = []
    for tag in priority + general:
        if tag not in seen:
            seen.add(tag)
            result.append(tag)

    # If no hashtags were embedded in the awareness text, synthesise from
    # signal keywords — guarantees non-empty output.
    if not result:
        for line in awareness.splitlines():
            m = re.match(r"\[(HIGH|MEDIUM|LOW)\]\s+(.+)", line.strip())
            if m:
                words = re.findall(r"[A-Za-z]{5,}", m.group(2))
                for w in words[:3]:
                    tag = f"#{w.lower()}"
                    if tag not in seen:
                        seen.add(tag)
                        result.append(tag)
            if len(result) >= 4:
                break

        # Always include a platform tag if we had to synthesise
        plat_tag = f"#{plat_lower}"
        if plat_tag not in seen:
            result.insert(0, plat_tag)

    return result[:8]


_CLOCK_RE = re.compile(r"(?<!\d)(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b", re.IGNORECASE)
_POSTING_RE = re.compile(r"\b(?:post(?:ing|ed)?|publish\w*|best times?|peak|engagement window|schedule\w*)\b", re.IGNORECASE)


def _clock(line: str) -> Optional[str]:
    m = _CLOCK_RE.search(line)
    if not m:
        return None
    hour = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "pm" else 0)
    return f"{hour:02d}:{int(m.group(2) or 0):02d}"


def _parse_timing_from_awareness(awareness: str, platform: str) -> str:
    """
    The posting time that the context states for this platform, or the
    platform's own usual hour. Words in people's posts ("latest", "tonight",
    "doors 8pm") are no statement about when to post and are not read.
    """
    if not awareness:
        return ""

    plat_lower = platform.lower()
    today = datetime.datetime.now(datetime.timezone.utc).date()
    in_timing = False
    for line in awareness.splitlines():
        stripped = line.strip()
        # Observed posts arrive as one line of JSON. They are other people's words.
        if stripped.startswith(("{", "[{", "External observations")):
            continue
        if "TIMING" in stripped:
            in_timing = True
            continue
        if stripped.startswith("==="):
            in_timing = False
        if plat_lower in stripped.lower() and (in_timing or _POSTING_RE.search(stripped)):
            stated = _clock(stripped)
            if stated:
                return f"{today}T{stated}:00Z"
    name = {"x": "twitter", "meta": "facebook"}.get(plat_lower, plat_lower)
    return f"{today}{BEST_POSTING_TIMES.get(name, 'T18:00:00Z')}"


def _pdim_hashtags(platform: str) -> List[str]:
    """
    Fetch platform-specific hashtags stored in pdim by prior awareness cycles.
    Returns [] if pdim is offline or no data exists yet.
    """
    try:
        from storage_client import get_storage
        store = get_storage()
        key = f"dist:hashtags:{platform.lower()}"
        data = store.lrange(key, 0, 7)
        return [h for h in data if isinstance(h, str) and h.startswith("#")]
    except Exception:
        return []


def _store_hashtags_to_pdim(platform: str, hashtags: List[str]) -> None:
    """Persist discovered hashtags back to pdim for future requests."""
    if not hashtags:
        return
    try:
        from storage_client import get_storage
        store = get_storage()
        key = f"dist:hashtags:{platform.lower()}"
        existing = set(store.lrange(key, 0, -1) or [])
        new_tags = [h for h in hashtags if h not in existing]
        if new_tags:
            store.lpush(key, *new_tags)
            store.ltrim(key, 0, 31)
    except Exception:
        pass


# ── Agent ──────────────────────────────────────────────────────────────────────

class DistributionAgent:
    def __init__(self, model: CreativeModel):
        self.model = model
        self._garble_probe_done = False

    from ai_model.generation.awareness import generation_guard

    @generation_guard
    def run(self, req: DistributionRequest) -> DistributionResponse:
        from ai_model.generation.awareness import require_context, sampling_seed, snapshot_hash
        from ai_model.studio.model import studio_of
        if studio_of(self.model) is not None:
            # Its script is the finished caption; writing it twice would only blur it.
            return self._package(req)
        awareness = require_context(req.platform, "text") + "\n" + (req.awareness or "")
        caption = self.model.generate(
            awareness + "\n" + f"Platform: {req.platform}\nCaption for:\n{req.script}",
            seed=sampling_seed(), snapshot_hash=snapshot_hash())
        from ..request_intelligence import looks_garbled, garble_reason
        from .script_agent import (
            _contains_metadata_leak, _awareness_without_controls,
            _control_payloads, _control_values,
        )
        controls = _control_payloads(awareness)
        semantics = " ".join(value for payload in controls.values()
                             for value in _control_values(payload))
        whitelist = f"{req.script} {_awareness_without_controls(awareness)} {semantics}"
        if looks_garbled(caption or "", whitelist=whitelist):
            logger.warning("[garble-guard] rejecting unreadable distribution output reason=%s platform=%s",
                           garble_reason(caption or "", whitelist=whitelist), req.platform)
            raise ValueError("Checkpoint output failed distribution readability check")
        if _contains_metadata_leak(caption or "", awareness):
            logger.warning("[garble-guard] distribution output copied awareness metadata; rejecting candidate platform=%s",
                           req.platform)
            raise ValueError("Checkpoint output copied distribution awareness metadata")
        if not self._is_meaningful(caption):
            raise ValueError("Model returned no meaningful distribution caption")
        return DistributionResponse(
            caption=caption,
            hashtags=_parse_hashtags_from_awareness(awareness, req.platform),
            posting_time=_parse_timing_from_awareness(awareness, req.platform))

    @generation_guard
    def compose_live_awareness(self, req: DistributionRequest) -> DistributionResponse:
        """Package already-composed live-awareness copy without trained weights.

        This is the explicit pre-checkpoint serving path. ScriptAgent has
        produced and safety-checked the actual copy from the caller brief and
        pinned fresh awareness; this step only derives distribution metadata.
        """
        return self._package(req)

    def _package(self, req: DistributionRequest) -> DistributionResponse:
        from ai_model.generation.awareness import require_context

        awareness = require_context(req.platform, "text") + "\n" + (req.awareness or "")
        caption = (req.script or "").strip()
        if not self._is_meaningful(caption):
            raise ValueError("Live-awareness social script is not usable for distribution")
        hashtags = _parse_hashtags_from_awareness(awareness, req.platform)
        # The report changed this answer only if one of its hashtags is in it.
        from ai_model.generation.awareness import note_trend_use, trend_rows
        posts = " ".join(row["text"] for row in trend_rows() or []).lower()
        note_trend_use("hashtags", [tag for tag in hashtags if posts and tag.lower() in posts])
        return DistributionResponse(
            caption=caption,
            hashtags=hashtags,
            posting_time=_parse_timing_from_awareness(awareness, req.platform),
        )

    def _is_meaningful(self, text: str) -> bool:
        if not text or len(text) < 10:
            return False
        control_count = sum(1 for w in text.split() if w.startswith("<") and w.endswith(">"))
        total = len(text.split())
        if total == 0:
            return False
        return control_count / total < 0.5
