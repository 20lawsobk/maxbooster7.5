"""Closed social-platform optimization registry for the awareness bus."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

PLATFORMS = (
    "facebook", "instagram", "youtube", "tiktok",
    "threads", "google_business", "x", "linkedin",
)
ALIASES = {
    "meta": "facebook",
    "google business": "google_business",
    "googlebusiness": "google_business",
    "google-business": "google_business",
    "twitter": "x",
    "twitter/x": "x",
}


def _load_registry() -> dict[str, Any]:
    here = Path(__file__).resolve()
    candidates = [
        Path.cwd() / "shared" / "social-platform-optimization.json",
        here.parents[5] / "shared" / "social-platform-optimization.json",
    ]
    for candidate in candidates:
        if candidate.is_file():
            data = json.loads(candidate.read_text(encoding="utf-8"))
            profiles = data.get("platforms")
            if set(profiles or {}) != set(PLATFORMS):
                raise RuntimeError("Invalid social awareness optimization registry")
            policy = data.get("profileSourcingQuality")
            weights = policy.get("weights") if isinstance(policy, dict) else None
            required = policy.get("requiredFactors") if isinstance(policy, dict) else None
            if (
                not isinstance(policy, dict)
                or policy.get("benchmark") != "google_veo_generated_content"
                or policy.get("calibrationStatus") != "provisional"
                or policy.get("decisionUnit") != "public_content_observation"
                or policy.get("rangeScope") != "global_observation_cohort"
                or policy.get("profileSpecificThresholds") is not False
                or policy.get("maximumIsHardLimit") is not False
                or policy.get("scoreScale") != {"min": 0, "max": 100}
                or policy.get("minimumEligibleScore") != 70
                or policy.get("preferredScoreRange") != {"min": 80, "max": 95}
                or policy.get("exactMatchRequired") is not False
                or policy.get("missingEvidencePolicy") != "do_not_impute"
                or type(policy.get("minimumEvidenceCoverage")) not in (int, float)
                or not 0 < policy["minimumEvidenceCoverage"] <= 1
                or not isinstance(weights, dict)
                or set(weights) != {
                    "creativeQuality", "musicRelevance", "platformFit",
                    "measuredPerformance", "freshness", "sourceProvenance",
                }
                or any(type(weight) not in (int, float) or weight < 0 for weight in weights.values())
                or abs(sum(weights.values()) - 1.0) > 0.001
                or not isinstance(required, list)
                or not {"creativeQuality", "musicRelevance", "platformFit"}.issubset(required)
                or any(factor not in weights for factor in required)
            ):
                raise RuntimeError("Invalid profile sourcing quality policy")
            return data
    raise FileNotFoundError("shared/social-platform-optimization.json")


def profile_sourcing_quality_policy() -> dict[str, Any]:
    """Return a copy of the validated, provisional Veo match-potential policy."""
    registry = _load_registry()
    return json.loads(json.dumps(registry["profileSourcingQuality"]))


def normalize_platform(value: Any) -> str:
    raw = str(value or "").strip().lower()
    normalized = ALIASES.get(raw, raw.replace(" ", "_"))
    if normalized not in PLATFORMS:
        raise ValueError(f"Unsupported social awareness platform: {value}")
    return normalized


def platform_profile(value: Any) -> dict[str, Any]:
    """The researched profile of one of the eight platforms."""
    return dict(_load_registry()["platforms"][normalize_platform(value)])


def format_platform_optimization(value: Any) -> str:
    platform = normalize_platform(value)
    registry = _load_registry()
    profile = registry["platforms"][platform]
    return "\n".join((
        f"[PLATFORM_OPTIMIZATION platform={platform} revision={registry['revision']}]",
        f"Content shape: {profile['contentShape']}.",
        f"Length: {profile['length']['min']}-{profile['length']['max']} {profile['length']['unit']}. Formats: {', '.join(profile['format'])}.",
        f"Audience intent: {', '.join(profile['audienceIntent'])}.",
        f"Cadence: {profile['cadence']}. CTA: {profile['cta']}.",
        f"Hashtag/keyword policy: {profile['hashtagKeywordPolicy']}.",
        f"Primary engagement signals: {', '.join(profile['engagementSignals'])}.",
        f"Quality dimensions: {', '.join(profile['qualityDimensions'])}.",
    ))


def append_platform_optimization(awareness: Any, value: Any) -> str:
    """Add the validated static profile once; non-social targets stay unchanged."""
    current = awareness.strip() if isinstance(awareness, str) else ""
    raw = str(value or "").strip().lower()
    if not raw or raw in {"general", "music", "songwriting"}:
        return current
    try:
        platform = normalize_platform(raw)
    except ValueError:
        return current
    marker = f"[PLATFORM_OPTIMIZATION platform={platform} "
    if marker in current:
        return current
    return "\n".join(part for part in (current, format_platform_optimization(platform)) if part)


def platform_optimization_revision(value: Any) -> str | None:
    """Return the configured profile revision for supported social targets."""
    try:
        normalize_platform(value)
    except ValueError:
        return None
    return str(_load_registry()["revision"])