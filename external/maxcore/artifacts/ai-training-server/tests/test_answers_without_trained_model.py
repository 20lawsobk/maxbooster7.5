"""Every feature that used to answer "unavailable" now answers, with the real server.

Trained weights are absent and there is no trend report, which is the hardest
state the service is expected to work in.
"""
import asyncio
import base64
import shutil

import pytest
from fastapi import HTTPException


@pytest.fixture(autouse=True)
def bare_service(monkeypatch):
    import server
    import storage_client
    from ai_model import awareness

    monkeypatch.setenv("MAXCORE_SERVING_RELEASE", "live-awareness")
    monkeypatch.setattr(server, "_model_ready", False)
    monkeypatch.setattr(server, "_live_serving_model", None, raising=False)
    monkeypatch.setattr(awareness, "current_snapshot", lambda: None)
    if server._script_agent is None:
        from ai_model.agents.script_agent import ScriptAgent
        monkeypatch.setattr(server, "_script_agent", ScriptAgent(None))
    if server._distribution_agent is None:
        from ai_model.agents.distribution_agent import DistributionAgent
        monkeypatch.setattr(server, "_distribution_agent", DistributionAgent(None))

    class Curriculum:
        def get_top_performers(self, *_args, **_kwargs):
            return []

        def get_user_stats(self, *_args, **_kwargs):
            return {}

        def get_user_curriculum(self, *_args, **_kwargs):
            return []

    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: Curriculum())


def call(handler, request, **extra):
    return asyncio.run(handler(request, _key={"id": "test", "scopes": ["generate"]}, **extra))


def test_scores_sentiment_and_predictions_answer():
    import server

    score = call(server.api_content_score, server.ApiContentScoreRequest(
        text="What does your favorite rainy night sound like? Tell me below", platform="instagram"))
    assert 0 <= score["score"] <= 100 and score["trends_used"] is False
    mood = call(server.api_analyze_sentiment, server.ApiSentimentRequest(text="I love this song"))
    assert mood["label"] == "positive"
    for action in ("viral_potential", "predict_engagement", "best_time", "recommend_type", "optimize_schedule"):
        answer = call(server.api_predict_engagement, server.ApiPredictEngagementRequest(
            platform="instagram", action=action))
        assert answer["success"] is True
    viral = call(server.api_infer_viral_score, server.ApiViralScoreRequest(
        caption="Listen to my new single", platform="tiktok"))
    assert viral["overall"] == pytest.approx(viral["viral_score"], abs=100)
    assert viral["predictedEngagement"] is None


def test_social_autopilot_plans_from_the_artists_own_themes():
    import server

    result = call(server.platform_social_autopilot, server.PlatformAutopilotRequest(
        user_id="artist-1", platform="instagram", recent_posts=[],
        content_themes=["late night writing sessions"]))
    topics = result["recommendations"]["next_topics"]
    assert topics and "late night writing sessions" in str(topics)
    assert result["trends_used"] is False


def test_release_and_video_plans_are_written():
    import server

    release = call(server.platform_distribution_plan, server.PlatformDistributionRequest(
        user_id="artist-1", track_title="Paper Lanterns", genre="rnb"))
    assert "Paper Lanterns" in str(release)
    video = call(server.platform_video_generate, server.PlatformVideoRequest(
        user_id="artist-1", topic="Paper Lanterns", platform="instagram"))
    assert "Paper Lanterns" in str(video)


def test_a_misnamed_safety_field_is_refused_instead_of_passing():
    import server

    with pytest.raises(ValueError):
        server.ApiSafetyScreenRequest(content="kill yourself")
    verdict = call(server.api_safety_screen, server.ApiSafetyScreenRequest(text="kill yourself"))
    assert verdict["allowed"] is False


@pytest.mark.skipif(not shutil.which("espeak-ng"), reason="narrator program is not installed here")
@pytest.mark.parametrize("audio_format,magic", [("wav", b"RIFF"), ("mp3", None)])
def test_narration_is_spoken(audio_format, magic):
    import server

    spoken = call(server.api_generate_speech, server.ApiSpeechRequest(
        text="Paper Lanterns is out on Friday.", voice="en-us+m3", format=audio_format, max_duration=30))
    audio = base64.b64decode(spoken["audio_data"])
    assert 1 < spoken["duration"] < 10
    assert len(audio) > 5_000
    if magic:
        assert audio.startswith(magic)


def test_narration_without_words_or_program_is_a_clear_refusal(monkeypatch):
    import server
    from ai_model.audio import voiceover

    with pytest.raises(HTTPException) as empty:
        call(server.api_generate_speech, server.ApiSpeechRequest(text="#newmusic https://example.test"))
    assert empty.value.status_code == 422
    monkeypatch.setattr(voiceover, "ESPEAK_BIN", "")
    with pytest.raises(HTTPException) as missing:
        call(server.api_generate_speech, server.ApiSpeechRequest(text="Hello"))
    assert missing.value.status_code == 503
