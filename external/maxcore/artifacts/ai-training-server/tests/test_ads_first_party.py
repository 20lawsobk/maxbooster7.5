"""Tests for the first-party organic ad engine (plan + measurement)."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ai_model.advertising.first_party import (  # noqa: E402
    CreativeSignal,
    detect_fatigue,
    forecast,
    measure_delivery,
    plan_delivery,
    wilson_lower_bound,
)


def _hours_ago(hours: float) -> str:
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()


def test_cold_start_plan_marks_exploration() -> None:
    plan = plan_delivery(
        creatives=[CreativeSignal(creative_id="c1")],
        platforms=["instagram", "tiktok"],
    )
    assert plan.strategy == "cold_start"
    assert len(plan.slots) == 2
    assert all(slot.exploration for slot in plan.slots)
    assert plan.signal_count == 0


def test_measured_creative_ranks_above_low_performer() -> None:
    plan = plan_delivery(
        creatives=[
            CreativeSignal(creative_id="winner", impressions=5000, clicks=200),
            CreativeSignal(creative_id="weak", impressions=5000, clicks=20),
        ],
        platforms=["instagram"],
    )
    assert plan.slots[0].creative_id == "winner"
    assert plan.slots[0].exploration is False
    assert plan.strategy == "ucb1_wilson"


def test_daily_cap_blocks_platform() -> None:
    plan = plan_delivery(
        creatives=[CreativeSignal(creative_id="c1")],
        platforms=["instagram", "tiktok"],
        recent_posts=[("instagram", _hours_ago(2))],
        daily_post_limit=1,
        min_hours_between_posts=0,
    )
    assert [blocked["platform"] for blocked in plan.blocked_platforms] == ["instagram"]
    assert {slot.platform for slot in plan.slots} == {"tiktok"}


def test_minimum_spacing_defers_platform() -> None:
    plan = plan_delivery(
        creatives=[CreativeSignal(creative_id="c1")],
        platforms=["instagram"],
        recent_posts=[("instagram", _hours_ago(1))],
        daily_post_limit=5,
        min_hours_between_posts=4,
    )
    assert plan.slots == []
    assert plan.deferred is True
    assert "minimum spacing" in plan.blocked_platforms[0]["reason"]


def test_measure_requires_reach_before_judging() -> None:
    measurement = measure_delivery(
        series=[{"impressions": 20, "engagements": 2, "clicks": 1, "conversions": 0}],
        creatives=[],
    )
    assert measurement["next_action"] == "TEST"
    assert measurement["confidence"] == "low"


def test_measure_amplifies_peak_delivery() -> None:
    measurement = measure_delivery(
        series=[{"impressions": 2000, "engagements": 140, "clicks": 50, "conversions": 5}],
        creatives=[CreativeSignal(creative_id="c1", impressions=2000, clicks=50)],
    )
    assert measurement["next_action"] == "AMPLIFY"
    assert measurement["metrics"]["engagement_rate"] == 7.0
    assert measurement["creative_scores"][0]["creative_id"] == "c1"


def test_measure_refreshes_decayed_creative() -> None:
    series = [
        {"impressions": 1000, "engagements": 80, "clicks": 10, "conversions": 1},
        {"impressions": 1000, "engagements": 80, "clicks": 10, "conversions": 1},
        {"impressions": 1000, "engagements": 80, "clicks": 10, "conversions": 1},
        {"impressions": 1000, "engagements": 20, "clicks": 5, "conversions": 0},
    ]
    measurement = measure_delivery(series=series, creatives=[])
    assert measurement["fatigue"]["level"] in ("medium", "high")
    assert measurement["next_action"] == "REFRESH"


def test_fatigue_and_forecast_are_deterministic() -> None:
    fatigue = detect_fatigue([0.05, 0.05, 0.05, 0.02])
    assert fatigue["level"] == "high"
    assert fatigue["decay_percent"] == 60.0
    projected = forecast([100, 100, 100, 100], horizon=7)
    assert projected is not None
    assert abs(projected["forecast"] - 100) < 1e-6
    assert projected["low"] <= projected["forecast"] <= projected["high"]
    assert forecast([]) is None


def test_wilson_bound_is_conservative() -> None:
    bound = wilson_lower_bound(40, 1000)
    assert 0 < bound < 0.04
    assert wilson_lower_bound(0, 0) == 0.0
