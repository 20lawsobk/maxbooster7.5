"""Measured answers: from supplied facts only, honest when there are too few."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from ai_model import measured_insights as m  # noqa: E402

POSTS = [
    {"platform": "instagram", "engagement_rate": rate, "content_type": kind,
     "posted_at": f"2026-12-{day:02d}T{hour:02d}:00:00Z"}
    for day, hour, rate, kind in (
        (1, 18, 6.0, "video"), (2, 18, 7.0, "video"), (3, 9, 2.0, "image"),
        (4, 9, 1.0, "image"), (5, 18, 8.0, "video"))
]


def test_no_function_claims_a_prediction_or_uses_randomness():
    source = Path(m.__file__).read_text(encoding="utf-8")
    assert "import random" not in source
    for answer in (m.content_checks("Listen now", "instagram"),
                   m.engagement_answer("best_time", "instagram", "", POSTS),
                   m.career_plan(m.CareerSnapshot())):
        assert answer["method"]["isPrediction"] is False
        assert answer["method"]["trainedModelRequired"] is False


def test_caption_check_leaves_unmeasured_parts_empty():
    result = m.viral_score("What does your favorite rainy night sound like? Tell me below",
                           "instagram", ["#newmusic"])
    assert 0 <= result["overall"] <= 100 and result["score"] == round(result["overall"] / 100, 4)
    for unknown in ("visualAppeal", "audioQuality", "trendAlignment"):
        assert result["factors"][unknown] is None
    assert result["predictedEngagement"] is None
    with_trends = m.viral_score("rainy night drives", "instagram", [], ["Rainy night playlists"])
    assert with_trends["factors"]["trendAlignment"] is not None


def test_engagement_answers_come_from_the_accounts_own_posts():
    assert m.engagement_answer("predict_engagement", "instagram", "", POSTS)["engagementRate"] == 6.0
    assert m.engagement_answer("best_time", "instagram", "", POSTS)["bestTime"] == "18:00"
    assert m.engagement_answer("recommend_type", "instagram", "", POSTS)["contentType"] == "video"


@pytest.mark.parametrize("action,field", [
    ("predict_engagement", "engagementRate"), ("best_time", "bestTime")])
def test_too_few_posts_give_a_reason_instead_of_a_number(action, field):
    answer = m.engagement_answer(action, "instagram", "", POSTS[:4])
    assert answer["enough_data"] is False
    assert answer[field] is None
    assert "at least 5" in answer["reason"]


def test_an_unknown_question_is_refused():
    with pytest.raises(ValueError):
        m.engagement_answer("read_minds", "instagram", "")


def test_career_plan_for_a_new_artist_starts_with_music_and_accounts():
    plan = m.career_plan(m.CareerSnapshot())
    assert [item["patternId"] for item in plan["recommendations"][:2]] == ["connect_social", "first_release"]
    assert len(plan["recommendations"]) >= 3
    for item in plan["recommendations"]:
        assert item["title"] and item["description"] and item["steps"] and item["actionUrl"].startswith("/")
        assert "%" not in item["expectedImpact"]
    assert {gap["severity"] for gap in plan["gaps"]} <= {"high", "medium"}


def test_career_plan_quotes_only_the_numbers_it_was_given():
    plan = m.career_plan(m.CareerSnapshot(
        totalStreams=5_200, totalFollowers=700, totalRevenue=0, releaseCount=3,
        daysSinceRelease=120, socialAccounts=["instagram", "tiktok"],
        platformStreams={"spotify": 5_000, "apple_music": 200}), limit=12)
    by_id = {item["patternId"]: item for item in plan["recommendations"]}
    assert "120 days" in by_id["release_gap"]["title"]
    assert "96%" in by_id["stream_concentration"]["title"]
    assert "5,200 streams" in by_id["royalty_setup"]["description"]
    assert "300 followers to reach 1,000" in by_id["follower_milestone"]["title"]


def test_account_health_needs_measured_days():
    empty = m.account_health("instagram", m.HealthMetrics())
    assert empty["status"] == "not_enough_data" and empty["overallScore"] is None
    falling = m.account_health("instagram", m.HealthMetrics(
        impressions=[1000, 1000, 1000, 200, 200, 200], engagement=[50, 50, 50, 10, 10, 10]))
    assert falling["metrics"]["reachTrend"] == "declining"
    assert falling["alerts"] and falling["overallScore"] < 60


def test_reach_check_never_calls_missing_numbers_a_ban():
    unknown = m.reach_check("tiktok", None)
    assert unknown["enough_data"] is False and unknown["isShadowbanned"] is False
    limited = m.reach_check("tiktok", m.ReachMetrics(
        hashtagReach=0, exploreReach=0, nonFollowerReach=0.5, newEngagement=12, searchVisibility=0))
    assert limited["isShadowbanned"] is True and limited["remediation"]


def test_choices_try_everything_once_then_follow_results():
    options = ["a", "b", "c"]
    assert m.choose(options, [])["chosen"] == "a"
    tried = [m.ChoiceOutcome(key="a", trials=1, reward_sum=1, last_selected_at=10)]
    assert m.choose(options, tried)["chosen"] == "b"
    known = [m.ChoiceOutcome(key=key, trials=50, reward_sum=total, last_selected_at=at)
             for key, total, at in (("a", 5, 1), ("b", 45, 2), ("c", 10, 3))]
    assert m.choose(options, known)["chosen"] == "b"
    with pytest.raises(ValueError):
        m.choose([" "], [])


@pytest.mark.parametrize("prompt,theme", [
    ("write a song about late night drives", "late night drives"),
    ("love", "love"), ("Give me a hook about losing you. make it sad", "losing you"),
    ("   ", "tonight")])
def test_songwriting_lines_use_the_writers_own_theme(prompt, theme):
    result = m.songwriting_prompts(prompt, "rnb", "a mood nobody listed")
    assert result["theme"] == theme
    assert len(result["suggestions"]) == 5 == len(set(result["suggestions"]))
    assert all(theme in line for line in result["suggestions"])
    assert result["source"] == "writing_prompts"


def test_songwriting_lines_already_in_the_song_are_not_offered_again():
    first = m.songwriting_prompts("rain", "pop", "sad")["suggestions"]
    again = m.songwriting_prompts("rain", "pop", "sad", "\n".join(first))["suggestions"]
    assert not set(first) & set(again)


def test_a_misspelled_field_is_refused():
    with pytest.raises(ValueError):
        m.CareerRequest(snapshot={}, max_recommendations=6)
    with pytest.raises(ValueError):
        m.HealthRequest(platform="instagram", recent_metrics={})


def test_sentiment_reads_negation():
    assert m.sentiment("I love this song")["label"] == "positive"
    assert m.sentiment("I do not love this song")["label"] != "positive"
