"""AwarenessBus — the nervous system.

Three live streams feed every Director:
1. Landscape: trending hashtags, sounds, viral formats (live)
2. Algorithm: per-platform ranking signals (research + observed)
3. Performance: real engagement feedback (when available)

All four modality Directors read from the same bus, so they share
context and stay coherent.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import logging
from typing import Dict, List, Optional

logger = logging.getLogger("maxcore.director")


@dataclass
class AwarenessSnapshot:
    """A point-in-time capture of all awareness streams."""

    # Landscape: live trends
    hashtags: List[str] = field(default_factory=list)
    sounds: List[str] = field(default_factory=list)
    viral_formats: List[str] = field(default_factory=list)

    # Algorithm: per-platform signals (from research JSON)
    platform_signals: Dict[str, Dict] = field(default_factory=dict)

    # Performance: observed engagement (when available)
    performance_hints: Dict[str, str] = field(default_factory=dict)

    def has_landscape(self) -> bool:
        return bool(self.hashtags or self.sounds or self.viral_formats)

    def for_platform(self, platform: str) -> Dict:
        """Platform-specific slice."""
        return {
            "hashtags": self.hashtags[:5],
            "sounds": self.sounds[:3],
            "formats": self.viral_formats[:3],
            "signals": self.platform_signals.get(platform, {}),
            "performance": self.performance_hints.get(platform, ""),
        }


class AwarenessBus:
    """Unified interface to all awareness systems."""

    def __init__(self):
        self._landscape_cache: Optional[dict] = None
        self._platform_cache: Optional[dict] = None
        from .analytics import FeedbackLoop
        self.feedback = FeedbackLoop()

    def snapshot(
        self,
        platforms: Optional[List[str]] = None,
    ) -> AwarenessSnapshot:
        """Capture current awareness across all streams."""
        snap = AwarenessSnapshot()

        # Stream 1: Landscape (live trends). The current awareness report is the
        # source; a separately configured landscape endpoint only fills gaps.
        try:
            from ai_model.awareness import current_snapshot
            from ai_model.awareness.reading import formats, hashtags
            report = current_snapshot()
            if report is not None:
                domains = report.to_dict()["domains"]
                snap.hashtags = hashtags(domains, platforms or ())
                snap.viral_formats = formats(domains, platforms or ())
        except Exception as exc:
            logger.warning("[AwarenessBus] report unavailable: %s", type(exc).__name__)
        try:
            from ai_model.awareness.sources import landscape_feed
            for kind, name in (("hashtags", "hashtags"), ("sounds", "sounds"), ("formats", "viral_formats")):
                if getattr(snap, name):
                    continue
                items = landscape_feed(kind) or []
                setattr(snap, name, [i.get("text", "") if isinstance(i, dict) else str(i) for i in items[:8]])
        except Exception as exc:
            logger.warning("[AwarenessBus] landscape endpoint unavailable: %s", type(exc).__name__)

        # Stream 2: Algorithm (platform research)
        # The registry module finds the file from its own place in the project.
        try:
            from ai_model.awareness.platform_discovery import platform_of
            from ai_model.platform_optimization import platform_profile
            for plat in (platforms or []):
                name = platform_of(plat)
                if not name:
                    continue
                prof = platform_profile(name)
                snap.platform_signals[plat] = {
                    "cta": prof.get("cta", ""),
                    "signals": prof.get("engagementSignals", []),
                    "quality": prof.get("qualityDimensions", []),
                    "hashtag_policy": prof.get("hashtagKeywordPolicy", ""),
                }
        except Exception as exc:
            logger.warning("[AwarenessBus] platform rules unavailable: %s", type(exc).__name__)

        # Stream 3: Performance (feedback loop).
        # When analytics is connected, real engagement data informs generation.
        try:
            for plat in (platforms or []):
                hints = self.feedback.get_hints(plat)
                if hints:
                    snap.performance_hints[plat] = hints.get("top_pattern", "")
        except Exception:
            pass

        return snap

    def trend_context(self, snap: AwarenessSnapshot) -> str:
        """Format trends as generation context."""
        parts = []
        if snap.hashtags:
            parts.append("Trending: " + ", ".join(snap.hashtags[:5]))
        if snap.viral_formats:
            parts.append("Formats: " + ", ".join(snap.viral_formats[:3]))
        return " | ".join(parts)
