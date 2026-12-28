"""Measured insights: transparent rules over facts, never a claimed prediction.

Every function here answers from what was actually supplied: the caller's text,
the account's own recorded numbers, or public platform guidance already in the
shared registry. Nothing samples a checkpoint, draws a random number, or invents
an engagement figure. When a question needs history the account does not have
yet, the answer says so (``enough_data: False``) instead of failing or guessing.

The pure functions have no I/O so they stay available while the live-trend
scanner, the training loops, or a trained checkpoint are not.
"""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any, Callable, Iterable, Optional

from pydantic import BaseModel, ConfigDict, Field

METHOD_VERSION = 1
MINIMUM_HISTORY = 5
DAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


# ── Small helpers ────────────────────────────────────────────────────────────

def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


def _clip(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, value))


def _method(name: str, **extra: Any) -> dict[str, Any]:
    return {"name": name, "version": METHOD_VERSION, "trainedModelRequired": False,
            "isPrediction": False, **extra}


def _platform_profile(platform: str) -> dict[str, Any]:
    from ai_model.platform_optimization import _load_registry, normalize_platform
    try:
        return _load_registry()["platforms"][normalize_platform(platform)]
    except (KeyError, ValueError, OSError, RuntimeError):
        return {}


def _hashtag_limit(platform: str) -> int:
    from ai_model.content_playbook import hashtag_cap
    name = (platform or "").strip().lower()
    return hashtag_cap("twitter" if name == "x" else name)


# ── Content checklist ────────────────────────────────────────────────────────

_CTA_RE = re.compile(
    r"\b(comment|share|save|follow|listen|stream|watch|tap|click|link|tell|reply|tag|"
    r"pre-?save|subscribe|download|join|book|rsvp|vote|send|drop)\b", re.IGNORECASE)
_WORD_RE = re.compile(r"[^\W_]+(?:['’-][^\W_]+)*", re.UNICODE)
_HASHTAG_RE = re.compile(r"#\w+")


def content_checks(text: str, platform: str, hashtags: Iterable[str] = (),
                   cta: str = "") -> dict[str, Any]:
    """Score observable writing choices. This is a checklist, not a forecast."""
    from ai_model.content_playbook import HIGH_AROUSAL_WORDS, HOOK_VISIBLE_CHARS

    raw = (text or "").strip()
    body = _HASHTAG_RE.sub(" ", raw).strip()
    words = [word.casefold() for word in _WORD_RE.findall(body)]
    first_line = next((line.strip() for line in body.splitlines() if line.strip()), "")
    tags = {tag.lstrip("#").casefold() for tag in [*hashtags, *_HASHTAG_RE.findall(raw)]
            if isinstance(tag, str) and tag.strip("# ")}
    checks: list[dict[str, Any]] = []

    def add(key: str, weight: int, score: float, detail: str, fix: str) -> None:
        score = round(_clip(score), 1)
        checks.append({"key": key, "weight": weight, "score": score,
                       "passed": score >= 70, "detail": detail,
                       **({} if score >= 70 else {"fix": fix})})

    opening = first_line[:HOOK_VISIBLE_CHARS]
    opening_words = {word.casefold() for word in _WORD_RE.findall(opening)}
    signals = sum((
        "?" in opening or "!" in opening,
        any(ch.isdigit() for ch in opening),
        bool(opening_words & {"you", "your", "you're", "i", "my", "we", "our"}),
        bool(opening_words & HIGH_AROUSAL_WORDS),
        10 <= len(first_line) <= HOOK_VISIBLE_CHARS,
    ))
    add("opening", 25, 0 if not opening else 25 + signals * 20,
        f"{signals} of 5 opening signals found in the first {HOOK_VISIBLE_CHARS} characters",
        "Open with a question, a number, or a line that speaks to one listener.")

    length = _platform_profile(platform).get("length") or {}
    unit, low, high = length.get("unit"), length.get("min"), length.get("max")
    if unit not in ("characters", "words"):
        unit, low, high = "characters", 60, 600
    size = len(raw) if unit == "characters" else len(words)
    if low <= size <= high:
        length_score = 100.0
    elif size < low:
        length_score = 100.0 * size / low
    else:
        length_score = 100.0 * high / size
    add("length", 20, length_score, f"{size} {unit}; this platform's guide is {low}-{high}",
        f"Aim for {low}-{high} {unit}.")

    has_cta = bool(_CTA_RE.search(f"{body} {cta or ''}"))
    add("call_to_action", 20, 100 if has_cta else 20,
        "Asks the reader to do something" if has_cta else "No clear request to the reader",
        "End by asking for one simple action, such as a comment, save or share.")

    limit = _hashtag_limit(platform)
    count = len(tags)
    tag_score = 40.0 if count == 0 else 100.0 if count <= limit else 100.0 * limit / count
    add("hashtags", 15, tag_score, f"{count} hashtags; the working limit here is {limit}",
        f"Use 1-{limit} precise hashtags.")

    feeling = len(set(words) & HIGH_AROUSAL_WORDS)
    add("feeling", 10, 30 + min(feeling, 3) * 25, f"{feeling} emotionally strong words",
        "Name the feeling the music gives.")

    sentences = [part for part in re.split(r"[.!?\n]+", body) if part.strip()]
    average = len(words) / len(sentences) if sentences else 0
    readability = 0.0 if not words else 100.0 if average <= 18 else 100.0 * 18 / average
    add("readability", 10, readability, f"{average:.0f} words per sentence on average",
        "Split long sentences.")

    total = sum(check["weight"] for check in checks)
    score = round(sum(check["score"] * check["weight"] for check in checks) / total, 1) if raw else 0.0
    return {"score": score, "checks": checks,
            "recommendations": [check["fix"] for check in
                                sorted(checks, key=lambda c: (c["score"] - 100) * c["weight"])
                                if "fix" in check],
            "method": _method("content_checklist")}


def _check_score(result: dict[str, Any], key: str) -> float:
    return next(check["score"] for check in result["checks"] if check["key"] == key)


def trend_overlap(text: str, observations: Optional[Iterable[str]]) -> Optional[float]:
    """Share of the caption's distinctive words also present in current public trends.

    Returns None when no current report exists: absence of evidence is reported as
    not measured, never as a neutral score.
    """
    if observations is None:
        return None
    ignored = {"the", "and", "for", "with", "this", "that", "from", "your", "you", "our",
               "are", "was", "has", "have", "new", "out", "now", "music"}
    terms = {w.casefold() for w in _WORD_RE.findall(text or "") if len(w) > 3} - ignored
    if not terms:
        return None
    observed: set[str] = set()
    for item in observations:
        observed.update(w.casefold() for w in _WORD_RE.findall(item or ""))
    if not observed:
        return None
    return round(_clip(100.0 * len(terms & observed) / min(len(terms), 5)), 1)


def viral_score(caption: str, platform: str, hashtags: Iterable[str] = (),
                observations: Optional[Iterable[str]] = None,
                history: Iterable[dict[str, Any]] = ()) -> dict[str, Any]:
    """Pre-post check in the shape the app reads. Unmeasurable factors stay null."""
    hashtags = list(hashtags or ())
    result = content_checks(caption, platform, hashtags)
    trend = trend_overlap(caption, observations)
    factors = {
        "hookStrength": _check_score(result, "opening"),
        "emotionalResonance": _check_score(result, "feeling"),
        "trendAlignment": trend,
        "hashtagOptimization": _check_score(result, "hashtags"),
        "visualAppeal": None,
        "audioQuality": None,
    }
    measured = [value for value in factors.values() if value is not None]
    overall = result["score"] if trend is None else round(result["score"] * 0.85 + trend * 0.15, 1)
    typical = typical_engagement(history, platform)
    return {
        "overall": overall, "score": round(overall / 100, 4), "factors": factors,
        "platformScores": {name: content_checks(caption, name, hashtags)["score"]
                           for name in ("tiktok", "instagram", "youtube", "twitter")},
        "recommendations": result["recommendations"][:5],
        "confidence": round(len(measured) / len(factors), 2),
        "confidence_basis": "share_of_factors_measured",
        "predictedEngagement": None,
        "accountTypicalEngagement": typical,
        "checks": result["checks"],
        "method": _method("content_checklist_with_trend_overlap"),
        "note": "A checklist score for the caption. Pictures and sound are not judged here.",
    }


# ── Account history ──────────────────────────────────────────────────────────

def _moment(row: dict[str, Any]) -> Optional[datetime]:
    for key in ("posted_at", "timestamp", "createdAt", "created_at"):
        value = row.get(key)
        number = _number(value)
        try:
            if number is not None:
                return datetime.fromtimestamp(number / 1000 if number > 1e11 else number, timezone.utc)
            if isinstance(value, str) and value:
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
                return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except (ValueError, OverflowError, OSError):
            continue
    return None


def _rate(row: dict[str, Any]) -> Optional[float]:
    for key in ("engagement_rate", "engagementRate"):
        value = _number(row.get(key))
        if value is not None and value >= 0:
            return value
    return None


def _history(rows: Iterable[dict[str, Any]], platform: str = "") -> list[dict[str, Any]]:
    wanted = {"x": "twitter"}.get((platform or "").lower(), (platform or "").lower())
    kept = []
    for row in rows or ():
        if not isinstance(row, dict) or _rate(row) is None:
            continue
        name = str(row.get("platform") or "").lower()
        if wanted and name and {"x": "twitter"}.get(name, name) != wanted:
            continue
        kept.append(row)
    return kept


def typical_engagement(rows: Iterable[dict[str, Any]], platform: str = "") -> dict[str, Any]:
    rates = sorted(_rate(row) for row in _history(rows, platform))
    if len(rates) < MINIMUM_HISTORY:
        return {"enough_data": False, "posts": len(rates), "needed": MINIMUM_HISTORY,
                "median": None, "low": None, "high": None}

    def at(fraction: float) -> float:
        position = fraction * (len(rates) - 1)
        base = int(position)
        upper = min(base + 1, len(rates) - 1)
        return round(rates[base] + (rates[upper] - rates[base]) * (position - base), 4)

    return {"enough_data": True, "posts": len(rates), "needed": MINIMUM_HISTORY,
            "median": at(0.5), "low": at(0.25), "high": at(0.75)}


def _group_best(rows: list[dict[str, Any]], key: Callable[[dict[str, Any]], Any],
                minimum: int = 2) -> list[dict[str, Any]]:
    groups: dict[Any, list[float]] = {}
    for row in rows:
        value = key(row)
        if value is not None and value != "":
            groups.setdefault(value, []).append(_rate(row))
    ranked = [{"value": value, "posts": len(rates), "average": round(math.fsum(rates) / len(rates), 4)}
              for value, rates in groups.items() if len(rates) >= minimum]
    return sorted(ranked, key=lambda item: (-item["average"], -item["posts"], str(item["value"])))


def engagement_answer(action: str, platform: str, content: str,
                      rows: Iterable[dict[str, Any]] = (), posts_per_week: Optional[int] = None,
                      observations: Optional[Iterable[str]] = None) -> dict[str, Any]:
    history = _history(rows, platform)
    base = {"success": True, "action": action, "platform": platform,
            "enough_data": len(history) >= MINIMUM_HISTORY, "posts_used": len(history),
            "source": "measured_history" if history else "content_checklist"}
    needs = (f"Needs at least {MINIMUM_HISTORY} measured posts on this platform; "
             f"{len(history)} so far.")
    hours = _group_best(history, lambda row: (lambda m: m.hour if m else None)(_moment(row)))
    if action == "viral_potential":
        score = viral_score(content, platform, (), observations, history)
        return {**base, "enough_data": True, "source": "content_checklist",
                "viralScore": score["score"], "score": score["score"],
                "recommendations": score["recommendations"], "checks": score["checks"],
                "method": score["method"]}
    if action == "predict_engagement":
        typical = typical_engagement(history)
        return {**base, "engagementRate": typical["median"], "range": typical,
                "method": _method("account_median_engagement"),
                **({} if typical["enough_data"] else {"reason": needs})}
    if action == "best_time":
        best = hours[0] if base["enough_data"] and hours else None
        return {**base, "bestTime": f"{best['value']:02d}:00" if best else None, "timezone": "UTC",
                "evidence": hours[:3], "method": _method("account_hourly_average"),
                **({} if best else {"reason": needs})}
    if action == "recommend_type":
        formats = _platform_profile(platform).get("format") or []
        ranked = _group_best(history, lambda row: row.get("content_type") or row.get("contentType"))
        best = ranked[0]["value"] if base["enough_data"] and ranked else (formats[0] if formats else None)
        return {**base, "contentType": best, "evidence": ranked[:3],
                "source": "measured_history" if ranked and base["enough_data"] else "platform_guide",
                "method": _method("account_format_average")}
    if action == "optimize_schedule":
        days = _group_best(history, lambda row: (lambda m: m.weekday() if m else None)(_moment(row)))
        wanted = min(7, max(1, int(posts_per_week or 3)))
        order = [item["value"] for item in days]
        spread = [1, 3, 5, 0, 2, 4, 6]
        order += [day for day in spread if day not in order]
        hour = hours[0]["value"] if base["enough_data"] and hours else None
        schedule = [{"day": DAYS[day], "time": f"{hour:02d}:00" if hour is not None else None}
                    for day in sorted(order[:wanted])]
        return {**base, "schedule": schedule, "timezone": "UTC",
                "source": "measured_history" if base["enough_data"] else "even_spacing",
                "method": _method("account_weekday_average"),
                **({} if base["enough_data"] else {"reason": needs})}
    raise ValueError("Unsupported engagement question")


# ── Sentiment ────────────────────────────────────────────────────────────────

_POSITIVE = frozenset("""love loved loving great amazing awesome beautiful best brilliant excited exciting
excellent fantastic favorite favourite fire fresh fun gorgeous grateful happy iconic incredible inspired
joy legendary masterpiece nice outstanding perfect proud stunning superb talented thankful vibe vibes
wonderful banger heat blessed winning good yes enjoy enjoyed smooth catchy dope""".split())
_NEGATIVE = frozenset("""hate hated awful bad boring broke broken cancel cringe dead disappointing
disappointed disgusting dull fail failed flop garbage horrible lame mess mid noise overrated poor sad
sick sloppy terrible tired trash ugly unlistenable weak worst worse annoying angry scam fake""".split())
_NEGATORS = frozenset("not no never isnt isn't dont don't doesnt doesn't didnt didn't wasnt wasn't cant can't wont won't without hardly".split())
_BOOSTERS = frozenset("very really so extremely absolutely totally insanely super".split())
_EMOTIONS = {
    "joy": frozenset("happy joy love loved excited fun proud grateful blessed smile celebrate dance".split()),
    "sadness": frozenset("sad cry crying tears miss missing lonely heartbreak hurt broken lost goodbye".split()),
    "anger": frozenset("angry hate mad furious rage sick annoying disgusting scam".split()),
    "surprise": frozenset("wow unexpected surprise surprised shocked unbelievable insane unreal finally".split()),
}


def sentiment(text: str, include_emotions: bool = False, include_toxicity: bool = False) -> dict[str, Any]:
    words = [w.casefold().replace("’", "'") for w in _WORD_RE.findall(text or "")]
    total = 0.0
    hits = 0
    for index, word in enumerate(words):
        polarity = 1.0 if word in _POSITIVE else -1.0 if word in _NEGATIVE else 0.0
        if not polarity:
            continue
        before = words[max(0, index - 3):index]
        if any(item in _NEGATORS for item in before):
            polarity *= -0.8
        if before and before[-1] in _BOOSTERS:
            polarity *= 1.3
        total += polarity
        hits += 1
    value = round(total / (abs(total) + 1.5), 3) if hits else 0.0
    label = "positive" if value > 0.1 else "negative" if value < -0.1 else "neutral"
    result: dict[str, Any] = {
        "sentiment": value, "label": label,
        "confidence": round(min(0.9, 0.4 + 0.12 * hits), 2) if hits else 0.3,
        "words_matched": hits, "source": "word_list", "method": _method("sentiment_word_list"),
    }
    if include_emotions:
        counts = {name: sum(word in vocabulary for word in words) for name, vocabulary in _EMOTIONS.items()}
        found = sum(counts.values())
        result["emotions"] = {name: round(count / found, 3) if found else 0.0
                              for name, count in counts.items()}
    if include_toxicity:
        from ai_model.safety import get_safety
        screened = get_safety().screen(text or "")
        result["toxicity"] = {0: 0.0, 1: 0.6, 2: 1.0}[int(screened.severity)]
        result["toxicity_categories"] = sorted(set(screened.categories))
    return result


# ── Career coaching from recorded account numbers ────────────────────────────

class CareerSnapshot(BaseModel):
    model_config = ConfigDict(extra="ignore")
    totalStreams: float = Field(0, ge=0)
    totalFollowers: float = Field(0, ge=0)
    totalRevenue: float = Field(0, ge=0)
    releaseCount: int = Field(0, ge=0)
    daysSinceRelease: Optional[float] = None
    socialAccounts: list[str] = Field(default_factory=list)
    topPlatform: Optional[str] = None
    topCity: Optional[str] = None
    savesPer100Streams: Optional[float] = None
    platformStreams: dict[str, float] = Field(default_factory=dict)


def career_plan(snapshot: CareerSnapshot, limit: int = 6) -> dict[str, Any]:
    s = snapshot
    items: list[dict[str, Any]] = []

    def add(pattern: str, kind: str, area: str, priority: int, severity: str, title: str,
            description: str, url: str, steps: list[str], why: str, timeframe: str) -> None:
        items.append({"patternId": pattern, "type": kind, "area": area, "priority": priority,
                      "severity": severity, "title": title, "description": description,
                      "actionUrl": url, "steps": steps, "expectedImpact": why,
                      "timeframe": timeframe})

    released = s.releaseCount > 0
    if not released:
        add("first_release", "release_consistency", "release_frequency", 1, "high",
            "Put out your first release",
            "No releases are recorded on your account yet. Everything else here builds on having music out.",
            "/distribution",
            ["Pick your most finished track", "Master it in the Studio",
             "Fill in the credits and artwork", "Choose a date at least two weeks away"],
            "Gives fans something to follow and starts your streaming numbers.", "2-4 weeks")
    elif s.daysSinceRelease is not None and s.daysSinceRelease > 45:
        days = int(s.daysSinceRelease)
        add("release_gap", "release_consistency", "release_frequency", 1,
            "high" if days > 90 else "medium", f"It has been {days} days since your last release",
            "A steady schedule gives listeners a reason to come back.", "/distribution",
            ["List the tracks that are closest to finished", "Pick one and set a date",
             "Share a short clip each week until it is out"],
            "Restarts regular activity on your profile.", "2-6 weeks")
    if released and s.releaseCount < 5:
        add("small_catalog", "benchmark", "release_volume", 2, "medium",
            f"Grow your catalog from {s.releaseCount} to 5 releases",
            "More songs give a new listener more to play after the first one.", "/studio",
            ["Finish one more track this month", "Try an acoustic or remix version of your best song",
             "Space releases a few weeks apart"],
            "More chances for each new listener to stay.", "2-4 months")
    connected = sorted({name.lower() for name in s.socialAccounts if name})
    if not connected:
        add("connect_social", "social_connect", "social_presence", 1, "high",
            "Connect your social accounts",
            "No social account is connected, so posts cannot be scheduled or measured.", "/social-media",
            ["Connect the account where you already have the most followers",
             "Schedule three posts for next week", "Check which one people respond to"],
            "Lets Max Booster post for you and measure what works.", "15 minutes")
    elif len(connected) == 1:
        add("second_platform", "platform_focus", "social_presence", 3, "low",
            f"Add a second platform next to {connected[0].replace('_', ' ').title()}",
            "Only one social account is connected.", "/social-media",
            ["Pick a platform your listeners use", "Connect it", "Reuse your best recent post there"],
            "You no longer depend on a single platform.", "1 week")
    if s.totalStreams > 0 and s.platformStreams:
        top_name, top_value = max(s.platformStreams.items(), key=lambda item: (item[1], item[0]))
        platform_total = math.fsum(s.platformStreams.values())
        share = 100 * top_value / platform_total if platform_total else 0
        if share >= 80 and len(s.platformStreams) > 1:
            add("stream_concentration", "platform_focus", "platform_mix", 2, "medium",
                f"{share:.0f}% of your streams come from {top_name.replace('_', ' ').title()}",
                "Most of your listening happens in one place.", "/analytics",
                ["Check that your profile is claimed on the other services",
                 "Link to a page that offers every service", "Pitch playlists on your second service"],
                "Spreads your income and lowers the risk of one service changing its rules.", "1-2 months")
    if s.topCity:
        add("top_city", "geo_targeting", "audience_location", 3, "low",
            f"Your strongest area is {s.topCity}",
            "Your recorded listeners are concentrated there.", "/analytics",
            [f"Mention {s.topCity} in a post", "Look for a local venue, radio show or playlist",
             "Offer a pre-save to people there first"],
            "Turns your strongest area into shows and support.", "1-2 months")
    if s.totalStreams >= 100 and s.savesPer100Streams is not None and s.savesPer100Streams < 2:
        add("low_saves", "engagement_boost", "engagement", 2, "medium",
            f"About {s.savesPer100Streams:.1f} of every 100 streams end in a save",
            "Most listeners play your music once without keeping it.", "/social-media",
            ["Ask people to save the song, not only to listen", "Pin the song on your profiles",
             "Share the part of the song people react to most"],
            "Saves bring listeners back without another post.", "2-4 weeks")
    for pattern, value, name, url in (
            ("follower_milestone", s.totalFollowers, "followers", "/social-media"),
            ("stream_milestone", s.totalStreams, "streams", "/distribution")):
        target = next((goal for goal in (100, 1_000, 10_000, 100_000, 1_000_000) if value < goal), None)
        if value > 0 and target and value >= target * 0.5:
            add(pattern, "benchmark", "milestone", 2, "medium",
                f"{int(target - value):,} {name} to reach {target:,}",
                f"You are at {int(value):,} {name}, more than halfway to your next milestone.", url,
                ["Tell your fans the goal", "Post an update each week", "Thank people when you reach it"],
                "Gives fans a shared goal to help with.", "Depends on your current pace")
    if s.totalStreams >= 100 and s.totalRevenue <= 0:
        add("royalty_setup", "benchmark", "royalties", 1, "high",
            "You have streams but no recorded income",
            f"{int(s.totalStreams):,} streams are recorded with no earnings against them.", "/royalties",
            ["Check your payout details", "Register your songs with a performing rights organization",
             "Compare your statement with your distributor's report"],
            "Makes sure you are paid for plays you already have.", "1-4 weeks")
    if len(items) < 3:
        add("weekly_rhythm", "content_optimization", "consistency", 3, "low",
            "Keep a simple weekly rhythm",
            "Your recorded numbers show nothing urgent. Consistency is the next thing to protect.",
            "/social-media",
            ["Share one work-in-progress clip", "Reply to your fans", "Check your analytics once a week"],
            "Keeps your numbers fresh so the next advice is more specific.", "Every week")
    if len(items) < 3:
        add("set_goal", "growth_opportunity", "planning", 3, "low", "Set one goal for this month",
            "A single goal makes it easier to choose what to do next.", "/career-coach",
            ["Choose one number to improve", "Write it as a goal here", "Review it in four weeks"],
            "Gives your coach something concrete to measure.", "4 weeks")
    order = {"high": 0, "medium": 1, "low": 2}
    items.sort(key=lambda item: (item["priority"], order[item["severity"]], item["patternId"]))
    gaps = [{"area": item["area"], "severity": item["severity"], "description": item["description"],
             "recommendation": item["title"], "actionUrl": item["actionUrl"], "steps": item["steps"],
             "expectedImpact": item["expectedImpact"], "timeframe": item["timeframe"]}
            for item in items if item["severity"] != "low"]
    return {"success": True, "recommendations": items[:max(1, min(12, limit))], "gaps": gaps,
            "source": "account_numbers", "method": _method("account_rules")}


# ── Account health from recorded reach ───────────────────────────────────────

class HealthMetrics(BaseModel):
    model_config = ConfigDict(extra="ignore")
    impressions: list[float] = Field(default_factory=list, max_length=400)
    engagement: list[float] = Field(default_factory=list, max_length=400)
    followers: list[float] = Field(default_factory=list, max_length=400)
    hashtagReach: list[float] = Field(default_factory=list, max_length=400)


def _half_change(values: list[float]) -> Optional[float]:
    clean = [value for value in values if _number(value) is not None and value >= 0]
    if len(clean) < 4:
        return None
    middle = len(clean) // 2
    old = math.fsum(clean[:middle]) / middle
    new = math.fsum(clean[middle:]) / (len(clean) - middle)
    return None if old <= 0 else round(100 * (new - old) / old, 1)


def account_health(platform: str, metrics: HealthMetrics) -> dict[str, Any]:
    m = metrics
    reach, engaged = _half_change(m.impressions), _half_change(m.engagement)
    followers, hashtag = _half_change(m.followers), _half_change(m.hashtagReach)
    changes = [value for value in (reach, engaged, followers, hashtag) if value is not None]
    total_reach, total_engaged = math.fsum(m.impressions), math.fsum(m.engagement)
    rate = round(100 * total_engaged / total_reach, 2) if total_reach > 0 else None
    base = {"success": True, "platform": platform, "alerts": [], "recommendations": [],
            "metrics": {"reachTrend": "stable", "engagementRate": rate,
                        "impressionRatio": None, "followerGrowth": followers,
                        "hashtagReach": hashtag},
            "changes": {"reach": reach, "engagement": engaged, "followers": followers,
                        "hashtagReach": hashtag},
            "source": "account_numbers", "method": _method("two_half_comparison")}
    if not changes:
        return {**base, "enough_data": False, "overallScore": None, "status": "not_enough_data",
                "recommendations": ["Connect this account and publish a few posts. "
                                    "At least 4 measured days are needed."]}
    score = round(_clip(75 + math.fsum(max(-60.0, min(40.0, value)) for value in changes)
                        / len(changes) * 0.6), 1)
    status = "healthy" if score >= 60 else "warning" if score >= 40 else "critical"
    if reach is not None:
        base["metrics"]["reachTrend"] = ("increasing" if reach > 10 else
                                         "declining" if reach < -10 else "stable")
    if m.impressions and m.followers and m.followers[-1] > 0:
        base["metrics"]["impressionRatio"] = round(m.impressions[-1] / m.followers[-1], 3)
    alerts, tips = [], []
    for name, change, kind, action in (
            ("Reach", reach, "reach_decline", "Go back to the format of your best recent post."),
            ("Engagement", engaged, "engagement_drop", "Ask one clear question in your next posts."),
            ("Hashtag reach", hashtag, "reach_decline", "Change to fewer, more specific hashtags.")):
        if change is not None and change <= -25:
            alerts.append({"type": kind, "severity": "high" if change <= -50 else "medium",
                           "message": f"{name} is down {abs(change):.0f}% compared with the earlier half "
                                      "of this period.", "suggestedAction": action, "resolved": False})
            tips.append(action)
    if not tips:
        tips.append("Keep your current rhythm; nothing measured here needs fixing.")
    return {**base, "enough_data": True, "overallScore": score, "status": status,
            "alerts": alerts, "recommendations": tips}


class ReachMetrics(BaseModel):
    model_config = ConfigDict(extra="ignore")
    hashtagReach: Optional[float] = None
    exploreReach: Optional[float] = None
    nonFollowerReach: Optional[float] = None
    newEngagement: Optional[float] = None
    searchVisibility: Optional[float] = None


def reach_check(platform: str, metrics: Optional[ReachMetrics]) -> dict[str, Any]:
    """Report measured discovery signals. No platform confirms a 'shadowban'."""
    names = {"hashtagVisibility": "hashtagReach", "explorePageReach": "exploreReach",
             "nonFollowerReach": "nonFollowerReach", "engagementFromNew": "newEngagement",
             "searchVisibility": "searchVisibility"}
    values = {public: _number(getattr(metrics, private)) if metrics else None
              for public, private in names.items()}
    known = [value for value in values.values() if value is not None]
    near_zero = sum(value <= 1 for value in known)
    result = {"success": True, "platform": platform, "indicators": values,
              "source": "account_numbers", "method": _method("discovery_signal_count"),
              "note": "Based on your own discovery numbers. Platforms do not confirm reach limits."}
    if len(known) < 3:
        return {**result, "enough_data": False, "isShadowbanned": False, "confidence": 0.0,
                "possibleCauses": [], "remediation": ["At least 3 discovery numbers are needed to check this."]}
    limited = near_zero / len(known) >= 0.6
    return {**result, "enough_data": True, "isShadowbanned": limited,
            "confidence": round(near_zero / len(known) if limited else 1 - near_zero / len(known), 2),
            "possibleCauses": (["Repeated or restricted hashtags", "Very frequent posting or following",
                                "A recent community guideline notice"] if limited else []),
            "remediation": (["Check your account status inside the platform's own settings",
                             "Pause hashtags for a few posts, then use new ones",
                             "Post original videos without watermarks"] if limited else [])}


# ── Choosing between options with recorded outcomes ──────────────────────────

class ChoiceOutcome(BaseModel):
    model_config = ConfigDict(extra="ignore")
    key: str
    trials: int = Field(0, ge=0)
    reward_sum: float = 0.0
    last_selected_at: Optional[float] = None


def choose(candidates: list[str], outcomes: list[ChoiceOutcome]) -> dict[str, Any]:
    """Try every option once, then balance measured results with exploration (UCB1)."""
    options = list(dict.fromkeys(item for item in candidates if isinstance(item, str) and item.strip()))
    if not options:
        raise ValueError("At least one option is required")
    known = {item.key: item for item in outcomes}
    last = max((item for item in outcomes if item.key in options and item.last_selected_at),
               key=lambda item: item.last_selected_at, default=None)
    pool = [item for item in options if last is None or item != last.key] or options
    trials = sum(known[item].trials for item in options if item in known)
    untried = [item for item in pool if item not in known or known[item].trials == 0]
    ranked = []
    for item in options:
        row = known.get(item)
        count = row.trials if row else 0
        average = row.reward_sum / count if row and count else 0.0
        score = math.inf if not count else average + math.sqrt(2 * math.log(max(trials, 2)) / count)
        ranked.append({"key": item, "trials": count, "average": round(average, 4),
                       "score": None if math.isinf(score) else round(score, 4)})
    if untried:
        chosen, reason = untried[0], "not_tried_yet"
    else:
        scores = {row["key"]: row["score"] for row in ranked}
        chosen = max(pool, key=lambda item: (scores[item], -options.index(item)))
        reason = "best_measured_balance"
    return {"success": True, "chosen": chosen, "reason": reason, "ranked": ranked,
            "source": "recorded_outcomes", "method": _method("ucb1")}


# ── Songwriting prompts ──────────────────────────────────────────────────────
# Line starters the writer finishes. They are writing exercises built around the
# writer's own theme, labelled as prompts, and never presented as model output.

_LINE_STARTERS = {
    "bright": (
        "I woke up with {theme} already playing in my head",
        "Turn it up, {theme} looks good on us tonight",
        "We took the long way home just to talk about {theme}",
        "Every light in the city knows about {theme}",
        "Put {theme} in the air and watch the room move",
        "I never planned on {theme}, but here I am smiling",
    ),
    "low": (
        "I keep {theme} in the pocket of a coat I never wear",
        "The kitchen light hums, and I am back at {theme}",
        "You left, and {theme} stayed at the table",
        "I practiced saying {theme} until it stopped hurting",
        "There is a quiet part of {theme} nobody warns you about",
        "Some nights {theme} is louder than the rain",
    ),
    "hard": (
        "They laughed about {theme} until I made it pay",
        "I built {theme} with the doors they closed on me",
        "Say {theme} to my face, I already heard it from the walls",
        "No backup plan, just {theme} and a borrowed mic",
        "Count the scars, every one of them says {theme}",
        "I came in with {theme}, I am leaving with the room",
    ),
    "open": (
        "Nobody told me {theme} would sound like this",
        "I wrote {theme} on my hand so I would not forget",
        "If {theme} had a color, it would be the one you wore",
        "Meet me where {theme} begins",
        "Half of {theme} is waiting, half of it is running",
        "The first time I understood {theme}, I was standing still",
    ),
}
_MOOD_FAMILY = {
    **dict.fromkeys(("happy", "uplifting", "energetic", "triumphant", "upbeat", "party", "joyful",
                     "hype", "summer", "fun", "excited"), "bright"),
    **dict.fromkeys(("sad", "melancholic", "nostalgic", "lonely", "heartbroken", "dark", "somber",
                     "chill", "mellow", "calm"), "low"),
    **dict.fromkeys(("aggressive", "angry", "gritty", "confident", "intense", "raw", "hard",
                     "rebellious"), "hard"),
}
_THEME_LEAD = re.compile(
    r"^(?:please\s+)?(?:(?:can you\s+)?(?:write|make|give|create|help)(?:\s+me)?(?:\s+with)?\s+)?"
    r"(?:(?:a|an|some|the|my)\s+)?(?:new\s+)?(?:song|verse|hook|chorus|bridge|lyrics?|lines?|ideas?)?\s*"
    r"(?:about|on|for|of)\s+", re.IGNORECASE)


def songwriting_theme(prompt: str) -> str:
    text = re.sub(r"\s+", " ", (prompt or "").strip())
    text = _THEME_LEAD.sub("", text, count=1)
    text = re.split(r"[.!?\n]", text, maxsplit=1)[0].strip(" ,;:-\"'")
    words = text.split(" ")
    return " ".join(words[:8]).strip() or "tonight"


def songwriting_prompts(prompt: str, genre: str = "", mood: str = "", existing: str = "",
                        count: int = 5) -> dict[str, Any]:
    theme = songwriting_theme(prompt)
    family = next((_MOOD_FAMILY[word] for word in _WORD_RE.findall((mood or "").casefold())
                   if word in _MOOD_FAMILY), "open")
    options = [line.format(theme=theme) for line in (*_LINE_STARTERS[family], *_LINE_STARTERS["open"])]
    options = list(dict.fromkeys(options))
    used = (existing or "").casefold()
    fresh = [line for line in options if line.casefold() not in used] or options
    # The same request keeps its order; new lyrics in the session rotate it.
    start = sum(ord(ch) for ch in f"{theme}|{genre}|{mood}|{len(used)}") % len(fresh)
    lines = [fresh[(start + index) % len(fresh)] for index in range(min(count, len(fresh)))]
    return {"success": True, "theme": theme, "suggestions": lines, "source": "writing_prompts",
            "method": _method("line_starters")}


# ── HTTP contracts ───────────────────────────────────────────────────────────

class _Request(BaseModel):
    """A misspelled field is refused instead of quietly producing a weaker answer."""
    model_config = ConfigDict(extra="forbid")


class CareerRequest(_Request):
    snapshot: CareerSnapshot
    limit: int = Field(6, ge=1, le=12)


class HealthRequest(_Request):
    platform: str = Field(min_length=1, max_length=40)
    metrics: HealthMetrics = Field(default_factory=HealthMetrics)


class ReachRequest(_Request):
    platform: str = Field(min_length=1, max_length=40)
    metrics: Optional[ReachMetrics] = None


class ChooseRequest(_Request):
    domain: str = Field(min_length=1, max_length=120)
    candidates: list[str] = Field(min_length=1, max_length=200)
    outcomes: list[ChoiceOutcome] = Field(default_factory=list, max_length=400)


class SongwritingRequest(_Request):
    prompt: str = Field(min_length=1, max_length=2000)
    genre: str = Field("", max_length=100)
    mood: str = Field("", max_length=100)
    existing: str = Field("", max_length=20000)


def create_router(require_generation: Callable):
    from fastapi import APIRouter, Depends, HTTPException

    router = APIRouter(prefix="/api/measured", dependencies=[Depends(require_generation)])

    @router.post("/career")
    def career_endpoint(request: CareerRequest):
        return career_plan(request.snapshot, request.limit)

    @router.post("/account-health")
    def health_endpoint(request: HealthRequest):
        return account_health(request.platform, request.metrics)

    @router.post("/reach-check")
    def reach_endpoint(request: ReachRequest):
        return reach_check(request.platform, request.metrics)

    @router.post("/songwriting")
    def songwriting_endpoint(request: SongwritingRequest):
        return songwriting_prompts(request.prompt, request.genre, request.mood, request.existing)

    @router.post("/choose")
    def choose_endpoint(request: ChooseRequest):
        try:
            return choose(request.candidates, request.outcomes)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    return router
