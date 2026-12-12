"""
First-party organic ad engine.

This module owns the delivery plan and the measurement decision for
advertising. It uses only measured signals the account already produced:
impressions, engagements, clicks, conversions, and post timestamps from the
account's own connected profiles. There is no bid, spend, auction, or
third-party ad-network input anywhere in this file.

The algorithms are deliberately small and inspectable:
  * UCB1 creative ranking with a Wilson lower bound (cold-start safe).
  * Per-platform daily caps and minimum spacing between posts.
  * Creative fatigue from a measured rate series.
  * Short-horizon forecasting with an explicit interval.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

Z_95 = 1.959963984540054
HOUR_MS = 3_600_000.0
DAY_MS = 86_400_000.0


def wilson_lower_bound(successes: int, trials: int, z: float = Z_95) -> float:
    """Wilson score lower bound, clamped to [0, 1]. Zero data returns zero."""
    if trials <= 0:
        return 0.0
    n = max(1, int(trials))
    p = min(1.0, max(0.0, float(successes) / n))
    denominator = 1.0 + (z * z) / n
    centre = p + (z * z) / (2 * n)
    margin = z * math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
    return max(0.0, min(1.0, (centre - margin) / denominator))


def ucb_score(successes: int, trials: int, total_trials: int) -> float:
    """
    Exploration-aware score. Measured variants get their Wilson lower bound
    plus a UCB1 bonus; unmeasured variants get a high exploration score so the
    planner never starves a new creative.
    """
    if trials <= 0:
        return 1.0
    bonus = math.sqrt((2.0 * math.log(max(2, total_trials))) / trials)
    return wilson_lower_bound(successes, trials) + min(0.25, bonus * 0.05)


def _hours_since(iso_timestamp: Optional[str], now_ms: float) -> Optional[float]:
    if not iso_timestamp:
        return None
    text = str(iso_timestamp).strip()
    if not text:
        return None
    try:
        normalized = text.replace("Z", "+00:00")
        from datetime import datetime

        parsed = datetime.fromisoformat(normalized)
        return max(0.0, (now_ms - parsed.timestamp() * 1000.0) / HOUR_MS)
    except Exception:
        return None


@dataclass
class CreativeSignal:
    creative_id: str
    platform: Optional[str] = None
    impressions: int = 0
    engagements: int = 0
    clicks: int = 0
    conversions: int = 0

    @property
    def trials(self) -> int:
        return max(0, int(self.impressions))

    @property
    def successes(self) -> int:
        return min(self.trials, max(0, int(self.clicks) or int(self.engagements)))


@dataclass
class PlanSlot:
    creative_id: str
    platform: str
    score: float
    exploration: bool
    reason: str


@dataclass
class PlanResult:
    strategy: str
    slots: List[PlanSlot] = field(default_factory=list)
    blocked_platforms: List[Dict[str, str]] = field(default_factory=list)
    deferred: bool = False
    signal_count: int = 0

    def as_dict(self) -> Dict[str, object]:
        return {
            "strategy": self.strategy,
            "slots": [
                {
                    "creative_id": slot.creative_id,
                    "platform": slot.platform,
                    "score": round(slot.score, 6),
                    "exploration": slot.exploration,
                    "reason": slot.reason,
                }
                for slot in self.slots
            ],
            "blocked_platforms": self.blocked_platforms,
            "deferred": self.deferred,
        }


def plan_delivery(
    creatives: Sequence[CreativeSignal],
    platforms: Sequence[str],
    recent_posts: Sequence[Tuple[str, Optional[str]]] = (),
    daily_post_limit: int = 3,
    min_hours_between_posts: float = 4.0,
    now_ms: Optional[float] = None,
) -> PlanResult:
    """Rank creative × platform slots and enforce caps and spacing."""
    now = now_ms if now_ms is not None else time.time() * 1000.0
    targets = [str(platform).strip().lower() for platform in platforms if str(platform).strip()]
    if not targets:
        targets = sorted({slot.platform for slot in creatives if slot.platform})
    targets = list(dict.fromkeys(targets))

    posts_by_platform: Dict[str, List[float]] = {platform: [] for platform in targets}
    for platform, posted_at in recent_posts:
        key = str(platform).strip().lower()
        age = _hours_since(posted_at, now)
        if age is None:
            continue
        posts_by_platform.setdefault(key, []).append(age)

    blocked: List[Dict[str, str]] = []
    allowed: List[str] = []
    deferred = False
    for platform in targets:
        ages = posts_by_platform.get(platform, [])
        last_24h = [age for age in ages if age < 24.0]
        if daily_post_limit <= 0 or len(last_24h) >= daily_post_limit:
            blocked.append(
                {
                    "platform": platform,
                    "reason": f"daily post limit reached ({daily_post_limit})",
                }
            )
            continue
        if ages and min(ages) < min_hours_between_posts:
            blocked.append(
                {
                    "platform": platform,
                    "reason": (
                        f"minimum spacing not met "
                        f"({min(ages):.1f}h < {min_hours_between_posts}h)"
                    ),
                }
            )
            deferred = True
            continue
        allowed.append(platform)

    total_trials = sum(creative.trials for creative in creatives)
    slots: List[PlanSlot] = []
    for platform in allowed:
        for creative in creatives:
            if creative.platform and str(creative.platform).strip().lower() not in ("", platform):
                continue
            score = ucb_score(creative.successes, creative.trials, total_trials)
            exploration = creative.trials == 0
            slots.append(
                PlanSlot(
                    creative_id=creative.creative_id,
                    platform=platform,
                    score=score,
                    exploration=exploration,
                    reason=(
                        "no measured delivery yet — test first"
                        if exploration
                        else (
                            f"measured click rate "
                            f"{(creative.successes / creative.trials) * 100:.2f}% "
                            f"over {creative.trials} impressions"
                        )
                    ),
                )
            )

    slots.sort(key=lambda slot: (-slot.score, slot.creative_id, slot.platform))
    return PlanResult(
        strategy="ucb1_wilson" if total_trials > 0 else "cold_start",
        slots=slots,
        blocked_platforms=blocked,
        deferred=deferred and not slots,
        signal_count=sum(1 for creative in creatives if creative.trials > 0),
    )


def _linear_slope(values: Sequence[float]) -> float:
    n = len(values)
    if n < 2:
        return 0.0
    mean_x = (n - 1) / 2.0
    mean_y = sum(values) / n
    numerator = sum((index - mean_x) * (value - mean_y) for index, value in enumerate(values))
    denominator = sum((index - mean_x) ** 2 for index in range(n))
    return numerator / denominator if denominator else 0.0


def detect_fatigue(values: Sequence[float]) -> Dict[str, object]:
    series = [max(0.0, float(value)) for value in values if value is not None]
    if len(series) < 3:
        return {"level": "none", "decay_percent": 0.0, "slope_per_day": 0.0, "points": len(series)}
    peak_window = max(1, len(series) // 2)
    peak = max(series[:peak_window]) or 0.0
    last = series[-1]
    decay = max(0.0, ((peak - last) / peak) * 100.0) if peak > 0 else 0.0
    level = (
        "high" if decay >= 50 else
        "medium" if decay >= 25 else
        "low" if decay >= 10 else
        "none"
    )
    return {
        "level": level,
        "decay_percent": round(decay, 2),
        "slope_per_day": round(_linear_slope(series), 6),
        "points": len(series),
    }


def forecast(values: Sequence[float], horizon: int = 1, alpha: float = 0.4) -> Optional[Dict[str, float]]:
    series = [max(0.0, float(value)) for value in values if value is not None]
    if not series:
        return None
    level = series[0]
    for value in series[1:]:
        level = alpha * value + (1 - alpha) * level
    mean = sum(series) / len(series)
    variance = (
        sum((value - mean) ** 2 for value in series) / (len(series) - 1)
        if len(series) > 1 else 0.0
    )
    error = math.sqrt(variance) * math.sqrt(max(1, horizon))
    point = max(0.0, level)
    return {
        "forecast": round(point, 2),
        "low": round(max(0.0, point - Z_95 * error), 2),
        "high": round(point + Z_95 * error, 2),
        "samples": len(series),
    }


def measure_delivery(
    series: Sequence[Dict[str, float]],
    creatives: Sequence[CreativeSignal],
    horizon_days: int = 7,
) -> Dict[str, object]:
    """
    Turn measured delivery into one next action.

    Thresholds are the same organic thresholds the rest of MaxCore uses:
    engagement >= 6% or click rate >= 2% is a peak; a decayed rate is a
    refresh; too little delivery is a test.
    """
    impressions = sum(max(0, int(point.get("impressions", 0) or 0)) for point in series)
    engagements = sum(max(0, int(point.get("engagements", 0) or 0)) for point in series)
    clicks = sum(max(0, int(point.get("clicks", 0) or 0)) for point in series)
    conversions = sum(max(0, int(point.get("conversions", 0) or 0)) for point in series)

    engagement_rate = (engagements / impressions * 100.0) if impressions else 0.0
    click_rate = (clicks / impressions * 100.0) if impressions else 0.0
    conversion_rate = (conversions / clicks * 100.0) if clicks else 0.0

    engagement_series = [
        (float(point.get("engagements", 0) or 0) / float(point.get("impressions", 0) or 1))
        for point in series
        if float(point.get("impressions", 0) or 0) > 0
    ]
    fatigue = detect_fatigue(engagement_series)
    impression_series = [float(point.get("impressions", 0) or 0) for point in series]
    projected = forecast(impression_series, horizon=horizon_days)

    creative_scores = []
    for creative in creatives:
        rate = (creative.successes / creative.trials * 100.0) if creative.trials else 0.0
        creative_scores.append(
            {
                "creative_id": creative.creative_id,
                "impressions": creative.trials,
                "click_rate": round(rate, 3),
                "wilson_lower": round(wilson_lower_bound(creative.successes, creative.trials) * 100.0, 3),
            }
        )
    creative_scores.sort(key=lambda row: -row["wilson_lower"])

    if impressions < 100:
        action = "TEST"
        reason = "Not enough measured reach to judge this delivery"
        confidence = "low"
    elif fatigue["level"] == "high":
        # A sharp decay overrides a still-high lifetime average: the creative
        # is already tiring, so more of the same reach will not recover it.
        action = "REFRESH"
        reason = "Measured rate decayed sharply against this creative's own peak"
        confidence = "high" if fatigue["points"] >= 4 else "medium"
    elif engagement_rate >= 6.0 or click_rate >= 2.0:
        action = "AMPLIFY"
        reason = "Measured engagement or click rate is at peak level"
        confidence = "high" if impressions >= 1_000 else "medium"
    elif fatigue["level"] == "medium":
        action = "REFRESH"
        reason = "Measured rate decayed against this creative's own peak"
        confidence = "medium"
    elif engagement_rate < 1.5 and impressions >= 1_000:
        action = "REFRESH"
        reason = "Measured engagement is below the organic floor after real reach"
        confidence = "medium"
    else:
        action = "MAINTAIN"
        reason = "Delivery is between the refresh floor and peak level"
        confidence = "medium"

    return {
        "next_action": action,
        "confidence": confidence,
        "reason": reason,
        "metrics": {
            "impressions": impressions,
            "engagements": engagements,
            "clicks": clicks,
            "conversions": conversions,
            "engagement_rate": round(engagement_rate, 3),
            "click_rate": round(click_rate, 3),
            "conversion_rate": round(conversion_rate, 3),
        },
        "fatigue": fatigue,
        "forecast": projected,
        "forecast_horizon_days": horizon_days,
        "creative_scores": creative_scores,
    }
