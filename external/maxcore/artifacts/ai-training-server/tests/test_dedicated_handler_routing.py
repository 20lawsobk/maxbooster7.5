"""Handler/legacy body contracts, distinct from real media route admission.

The dedicated-media HTTP tests exercise the production admission and delivery
pipeline. Explicit ``__wrapped__`` calls below test retained internal handlers;
they are not evidence that a retired automatic fallback is available publicly.
"""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException


def assert_account_curriculum_unavailable(handler, request):
    with pytest.raises(HTTPException) as err:
        asyncio.run(handler.__wrapped__(request, _key={}))
    assert err.value.status_code == 503
    assert "account curriculum is unavailable" in err.value.detail.lower()


@pytest.fixture(autouse=True)
def immutable_public_plan():
    from ai_model.awareness import bind
    from ai_model.generation.plan import GenerationPlan, active_plan
    from test_generation_route_bindings import snapshot
    with bind(snapshot()):
        token = active_plan.set(GenerationPlan.from_request(
            {"topic": "Paper Lanterns routing fixture"}, "content", "routing-fixture"))
        try:
            yield
        finally:
            active_plan.reset(token)


def test_ads_meta_uses_social_awareness_but_keeps_network_identity(monkeypatch):
    import server
    import storage_client

    class Ads:
        def get_winning_formula(self, *_args):
            return None

    monkeypatch.setattr(storage_client, "get_ads_client", lambda: Ads())
    monkeypatch.setattr(server, "_model_ready", True)
    curriculum_reads = []

    def top_performers(user_id, **kwargs):
        curriculum_reads.append((user_id, kwargs.get("platform")))
        return [{"style_tags": ["story", "video"]}]

    monkeypatch.setattr(storage_client, "get_curriculum_client",
                        lambda: SimpleNamespace(get_top_performers=top_performers))
    seen = []

    async def creative(**kwargs):
        seen.append(kwargs)
        return {"content_type": kwargs["ad_type"], "hook": "A real hook",
                "body": "Model-written campaign copy", "cta": "Listen now",
                "source": "model",
                "asset_status": "spec_only"}

    monkeypatch.setattr(server, "_generate_ad_creative", creative)
    monkeypatch.setattr(server, "_merged_awareness_for",
                        lambda req: f"social={req.platform}; {req.awareness}")
    monkeypatch.setattr(server, "_effective_awareness",
                        lambda platform, text: f"{text}; buffered={platform}")
    req = server.AdGenerateRequest(
        user_id="artist", product="Paper Lanterns", platform="meta",
        target_subtypes=["video", "audio", "text", "image"],
        connected_platforms=["instagram", "facebook"],
        num_creatives=4, awareness={"contextString": "quiet harbor"},
    )
    result = asyncio.run(server.ads_generate(req, _key={}))
    assert result["platform"] == "meta"
    assert result["delivery"]["model"] == "organic"
    assert result["delivery"]["conduits"] == ["instagram", "facebook"]
    assert "budget_split" not in result
    assert "peak_replication" not in result
    assert curriculum_reads == [
        ("artist", "facebook"),
        ("artist", "instagram"),
    ]
    assert [c["content_type"] for c in result["creatives"]] == [
        "video", "audio", "text", "image"]
    assert all(c["curriculum_tags"] == ["story", "video"] for c in seen)
    assert all("social=facebook" in c["awareness"] and
               "quiet harbor" in c["awareness"] for c in seen)
    assert "platform_benchmarks" not in result


def test_ads_optimize_scores_organic_metrics_only(monkeypatch):
    import server

    monkeypatch.setattr(server, "_model_ready", True)
    result = asyncio.run(server.ads_optimize(
        {
            "user_id": "artist",
            "platform": "instagram",
            "campaigns": [
                {"run_id": "strong", "impressions": 1000,
                 "engagements": 80, "clicks": 25, "conversions": 2},
                {"run_id": "early", "impressions": 50,
                 "engagements": 2, "clicks": 0, "conversions": 0},
            ],
        },
        _key={},
    ))
    by_id = {row["run_id"]: row for row in result["optimizations"]}
    assert by_id["strong"]["action"] == "AMPLIFY"
    assert by_id["early"]["action"] == "TEST"
    assert "roas" not in by_id["strong"]["metrics"]
    assert "spend" not in by_id["strong"]["metrics"]
    assert result["summary"]["amplify"] == 1


def test_paid_ad_optimizer_is_retired():
    import server

    with pytest.raises(HTTPException) as err:
        asyncio.run(server.api_optimize_ad(_key={}))
    assert err.value.status_code == 410
    assert "organic" in err.value.detail.lower()


def test_social_autopilot_conditions_base_model_on_requested_account_curriculum(
    monkeypatch,
):
    import server
    import storage_client

    curriculum_reads = []
    script_requests = []

    def top_performers(user_id, **kwargs):
        curriculum_reads.append(user_id)
        return [{
            "style_tags": ["story"],
            "content_type": "video",
            "engagement_rate": 6.0,
        }]

    class ScriptAgent:
        def run(self, request):
            script_requests.append(request)
            return SimpleNamespace(
                hook="A story from the studio",
                cta="Watch the clip",
                source="model",
            )

    class DistributionAgent:
        def run(self, request):
            return SimpleNamespace(posting_time="2026-11-18T18:00:00Z")

    async def in_thread(fn):
        return fn()

    async def ready():
        return None

    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: SimpleNamespace(
            get_top_performers=top_performers,
            get_user_stats=lambda _user_id: {},
        ),
    )
    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_script_agent", ScriptAgent())
    monkeypatch.setattr(server, "_distribution_agent", DistributionAgent())
    monkeypatch.setattr(server, "_in_thread", in_thread)
    monkeypatch.setattr(server, "_effective_awareness", lambda _platform, _text: "")
    monkeypatch.setattr(server, "_merged_awareness_for", lambda _req: "")

    request = server.PlatformAutopilotRequest(
        user_id="admin-owner",
        platform="instagram",
        recent_posts=[],
    )
    result = asyncio.run(server.platform_social_autopilot(request, _key={}))

    assert curriculum_reads == ["admin-owner"]
    assert script_requests
    assert script_requests[0].idea == "story"
    assert result["user_id"] == "admin-owner"
    assert result["model_powered"] is True
    assert result["recommendations"]["style_focus"] == ["story"]


def test_social_autopilot_does_not_hide_account_curriculum_storage_failure(
    monkeypatch,
):
    import server
    import storage_client

    def unavailable():
        raise RuntimeError("curriculum storage unavailable")

    monkeypatch.setattr(storage_client, "get_curriculum_client", unavailable)
    request = server.PlatformAutopilotRequest(
        user_id="admin-owner",
        platform="instagram",
        recent_posts=[],
    )

    with pytest.raises(HTTPException) as err:
        asyncio.run(server.platform_social_autopilot.__wrapped__(request, _key={}))

    assert err.value.status_code == 503
    assert "account curriculum is unavailable" in err.value.detail.lower()


def test_ads_generation_does_not_hide_account_curriculum_storage_failure(
    monkeypatch,
):
    import server
    import storage_client

    monkeypatch.setattr(
        storage_client,
        "get_ads_client",
        lambda: SimpleNamespace(get_winning_formula=lambda *_args: None),
    )
    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: (_ for _ in ()).throw(RuntimeError("curriculum storage unavailable")),
    )
    request = server.AdGenerateRequest(
        user_id="admin-owner",
        product="release",
        platform="meta",
    )

    with pytest.raises(HTTPException) as err:
        asyncio.run(server.ads_generate.__wrapped__(request, _key={}))

    assert err.value.status_code == 503
    assert "account curriculum is unavailable" in err.value.detail.lower()


def test_social_generation_does_not_silently_use_base_tone_when_curriculum_fails(
    monkeypatch,
):
    import server
    import storage_client

    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: (_ for _ in ()).throw(RuntimeError("curriculum storage unavailable")),
    )
    request = server.PlatformSocialRequest(
        user_id="creator-1",
        platform="instagram",
        topic="new single release",
    )

    assert_account_curriculum_unavailable(server.platform_social_generate, request)


def test_video_generation_does_not_silently_use_base_tone_when_curriculum_fails(
    monkeypatch,
):
    import server
    import storage_client

    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: (_ for _ in ()).throw(RuntimeError("curriculum storage unavailable")),
    )
    request = server.PlatformVideoRequest(
        user_id="creator-1",
        topic="new single release",
        platform="instagram",
    )

    assert_account_curriculum_unavailable(server.platform_video_generate, request)


def test_ads_autopilot_does_not_generate_from_cold_audience_after_curriculum_failure(
    monkeypatch,
):
    import server
    import storage_client

    class Ads:
        def analyse_portfolio(self, *_args, **_kwargs):
            return {}

        def get_peak_performers(self, *_args, **_kwargs):
            return []

    monkeypatch.setattr(storage_client, "get_ads_client", lambda: Ads())
    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: (_ for _ in ()).throw(RuntimeError("curriculum storage unavailable")),
    )
    request = server.AdAutopilotRequest(
        user_id="creator-1",
        platform="meta",
    )

    assert_account_curriculum_unavailable(server.ads_autopilot, request)


def test_ads_audience_does_not_return_fallback_guidance_after_curriculum_failure(
    monkeypatch,
):
    import server
    import storage_client

    class Ads:
        def get_peak_performers(self, *_args, **_kwargs):
            return []

    monkeypatch.setattr(storage_client, "get_ads_client", lambda: Ads())
    monkeypatch.setattr(
        storage_client,
        "get_curriculum_client",
        lambda: (_ for _ in ()).throw(RuntimeError("curriculum storage unavailable")),
    )
    request = server.AdAudienceRequest(
        user_id="creator-1",
        platform="meta",
        product="release",
    )

    assert_account_curriculum_unavailable(server.ads_audience, request)


def test_ad_script_uses_agent_run_and_exposes_source(monkeypatch):
    import server

    class Agent:
        def run(self, request):
            assert request.platform == "facebook"
            assert "account-specific measured style themes: story, video" in request.idea
            assert "quiet harbor" in request.awareness
            return SimpleNamespace(hook="Lanterns on the water",
                                   body="A mellow instrumental by June",
                                   cta="Listen to Paper Lanterns",
                                   source="model")

        def _awareness_compose(self, request):
            raise AssertionError("must attempt the dedicated agent run")

    async def in_thread(fn):
        return fn()

    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(server, "_in_thread", in_thread)
    result = asyncio.run(server._generate_ad_creative(
        "meta", "video", "Paper Lanterns", "streams",
        "June", "hip-hop", 0, awareness="quiet harbor",
        curriculum_tags=["story", "video"]))
    assert result["source"] == "model"
    assert result["asset_status"] == "spec_only"
    assert result["hook"] == "Lanterns on the water"


def test_ad_script_failure_is_not_disguised_as_template(monkeypatch):
    import server

    monkeypatch.setattr(server, "_model_ready", False)
    monkeypatch.setattr(server, "_script_agent", None)
    with pytest.raises(HTTPException) as err:
        asyncio.run(server._generate_ad_creative(
            "meta", "image", "Paper Lanterns", "streams",
            "June", None, 0, awareness="quiet harbor"))
    assert err.value.status_code == 503


def test_ad_awareness_fallback_is_not_claimed_as_generated(monkeypatch):
    import server

    class Agent:
        def run(self, request):
            return SimpleNamespace(hook="Awareness hook", body="Awareness body",
                                   cta="Awareness CTA", source="awareness")

    async def in_thread(fn):
        return fn()

    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(server, "_in_thread", in_thread)
    with pytest.raises(HTTPException) as err:
        asyncio.run(server._generate_ad_creative(
            "meta", "audio", "Paper Lanterns", "streams",
            "June", None, 0, awareness="quiet harbor"))
    assert err.value.status_code == 503
    assert err.value.detail["source"] == "awareness"


def test_campaign_passes_platform_specific_awareness_to_builder(monkeypatch):
    import server
    import ai_model.generation as generation

    captured = {}
    monkeypatch.setattr(server, "_model_ready", True)
    script_backend = SimpleNamespace(run=lambda request: None)
    monkeypatch.setattr(server, "_script_agent", script_backend)

    def build_campaign(**kwargs):
        captured.update(kwargs)
        return {"phases": []}

    monkeypatch.setattr(generation, "build_campaign", build_campaign)
    monkeypatch.setattr(server, "_merged_awareness_for",
                        lambda req: "quiet harbor")
    monkeypatch.setattr(server, "_effective_awareness",
                        lambda platform, raw: f"{raw}; platform={platform}")
    req = server.ApiGenerateCampaignRequest(
        title="Paper Lanterns", platforms=["instagram"], weeks=2)
    result = asyncio.run(server.api_generate_campaign(req, _key={}))
    assert captured["awareness"] == "quiet harbor; platform=instagram"
    assert captured["platforms"] == ["instagram"]
    assert captured["script_fn"] == script_backend.run
    assert result["phases"] == []
    assert result["source"] == "campaign_composer"


def test_studio_soundtrack_deadline_covers_admission_and_render():
    import server

    assert server._soundtrack_timeout(6) > 20
    assert server._soundtrack_timeout(600) == 300


def test_internal_model_and_health_listeners_are_loopback_only():
    from pathlib import Path

    source = (Path(__file__).resolve().parents[1] / "server.py").read_text()
    assert '_http.HTTPServer(("127.0.0.1", _HEALTHZ_PORT)' in source
    assert 'host="127.0.0.1",' in source
    assert '"0.0.0.0"' not in source


def test_requested_pathtrace_passes_subject_and_rejects_unsupported(monkeypatch):
    import server
    import ai_model.rta as rta
    import ai_model.generation as generation
    import ai_model.request_intelligence as ri

    subject = []
    monkeypatch.setattr(server, "_model_ready", True)

    def reject(**kwargs):
        subject.append(kwargs["prompt"])
        raise ValueError("RTA tracer cannot represent the requested subject")

    async def in_thread(fn):
        return fn()

    brief = SimpleNamespace(layout="square_1_1", tone="cinematic",
                            keywords=[], ai_disclosure=False,
                            to_dict=lambda: {})
    monkeypatch.setattr(ri, "build_brief", lambda **kwargs: brief)
    monkeypatch.setattr(ri, "visual_style_from_brief", lambda brief: [])
    monkeypatch.setattr(ri, "best_image_headline",
                        lambda *args: ("Lanterns", 0, 0))
    monkeypatch.setattr(generation, "extract_technique", lambda **kwargs: None)
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_visual_spec_agent", None)
    monkeypatch.setattr(server, "_image_engine", None)
    monkeypatch.setattr(server, "_in_thread", in_thread)
    monkeypatch.setattr(rta.api, "render_image", reject)
    req = server.ApiGenerateImageRequest(
        prompt="Paper lanterns reflected in a quiet harbor",
        render_engine="pathtraced", slots=[{"platform": "instagram"}])
    with pytest.raises(HTTPException) as err:
        asyncio.run(server.api_generate_image(req, _key={}))
    assert err.value.status_code == 422
    assert subject == ["Paper lanterns reflected in a quiet harbor"]


def test_soundtrack_passes_genre_mood_and_intent_to_isolated_renderer(monkeypatch, tmp_path):
    import server
    import ai_model.isolated_audio as isolated

    received = {}
    sound = tmp_path / "audio_vsnd_demo.mp3"
    sound.write_bytes(b"test-path-only")

    def render(exports, request, uploads_path, **kwargs):
        received.update(request)
        return {"url": f"/uploads/{sound.name}"}

    monkeypatch.setattr(server, "_UPLOADS_PATH", tmp_path)
    monkeypatch.setattr(server, "_job_read", lambda job_id: {"status": "rendering"})
    monkeypatch.setattr(isolated, "render_isolated", render)
    result = server._auto_soundtrack_path(
        "demo", 6, genre="hip-hop", mood="calm", intent="quiet harbor")
    assert result == str(sound)
    assert received["opts"] == {
        "genre": "hip-hop", "preferred_genres": ["hip-hop"],
        "preferred_mood": "calm", "intent": "quiet harbor"}


def test_dataset_audio_reports_bytes_and_targets_not_invented_measurements(
        monkeypatch, tmp_path):
    import base64
    import threading
    import server
    import storage_client
    import ai_model.audio.track_selector as selector
    import ai_model.audio.producer_tools as producer
    import ai_model.video.ffmpeg_util as ffmpeg

    sample = {"idx": 3, "bpm": 126.9, "key": "G major",
              "genres": ["hip-hop"]}

    class Storage:
        def get(self, key):
            if key == "mb:dataset:audio:meta":
                return {"num_chunks": 1, "index": [sample]}
            if key == "mb:dataset:audio:chunk:3":
                return {**sample, "source": "dataset",
                        "b64": base64.b64encode(b"source-audio").decode()}
            return None

    def fake_ffmpeg(command, **kwargs):
        from pathlib import Path
        Path(command[-1]).write_bytes(b"encoded-audio")
        return SimpleNamespace(returncode=0, stderr="")

    monkeypatch.setattr(server, "_UPLOADS_PATH", tmp_path)
    monkeypatch.setattr(server, "_AUDIO_RENDER_CACHE", {})
    monkeypatch.setattr(server, "_AUDIO_RENDER_CACHE_LOCK", threading.Lock())
    monkeypatch.setattr(storage_client, "get_storage", lambda: Storage())
    monkeypatch.setattr(selector, "select_audio_sample",
                        lambda *args: (sample, False))
    monkeypatch.setattr(ffmpeg, "run_ffmpeg", fake_ffmpeg)
    monkeypatch.setattr(producer, "master_export",
                        lambda src, dst, **kw: dst.write_bytes(b"encoded-audio"))
    result = server._render_audio_from_dataset(
        "audio_test", 92, "C minor", 4,
        {"preferred_genres": ["hip-hop"], "loudness_lufs": -14})
    assert result["waveform_source"] == "dataset_chunk_bytes"
    assert result["source_sample"]["role"] == "pool"
    assert (result["requested_bpm"], result["requested_key"]) == (92, "C minor")
    assert (result["bpm"], result["key"]) == (126.9, "G major")
    assert result["requested_loudness_lufs"] == -14
    assert result["loudness_target_applied"] is True
    assert result["loudness_lufs"] is None
    assert result["measured_bpm"] is None
    assert result["measured_key"] is None
    assert result["measured_loudness_lufs"] is None
    assert "not transformed or measured" in result["selection_warning"]


def test_model_script_guard_rejects_template_and_awareness():
    import server

    for source in ("template", "awareness", ""):
        with pytest.raises(HTTPException) as err:
            server._require_model_script(SimpleNamespace(
                source=source, hook="hook", body="body", cta="cta"))
        assert err.value.status_code == 503


def test_generic_content_rejects_stale_cached_awareness(monkeypatch):
    import server

    async def ready():
        return None

    async def in_thread(fn):
        return fn()

    class Cache:
        def compute(self, key, builder, namespace):
            assert key["generation_contract"] == server._GENERATION_CONTRACT
            assert namespace == "api_content_model_v2"
            return {"source": "cache", "result": {
                "success": True, "source": "awareness", "caption": "Trending everywhere"}}

    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_in_thread", in_thread)
    monkeypatch.setattr(server, "_get_pdim_orchestrator", lambda: Cache())
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_platform_optimization_awareness", lambda req: "")
    req = server.ContentRequest(topic="Paper Lanterns", platform="instagram")
    with pytest.raises(HTTPException) as err:
        asyncio.run(server.generate_content(req, _key={}))
    assert err.value.status_code == 503


def test_api_content_rejects_cached_fake_score(monkeypatch):
    import server

    class Coalescer:
        async def compute(self, key, fn):
            assert key["generation_contract"] == server._GENERATION_CONTRACT
            return {"source": "cache", "result": {
                "source": "ai_model",
                "generation_contract": server._GENERATION_CONTRACT,
                "caption": "unsupported six-month secret",
                "quality_score": 98, "confidence": 1}}

    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_get_async_coalescer", lambda: Coalescer())
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_platform_optimization_awareness", lambda req: "")
    req = server.ApiGenerateContentRequest(
        topic="Paper Lanterns", platform="instagram", tone="authentic")
    with pytest.raises(HTTPException) as err:
        asyncio.run(server.api_generate_content(req, _key={}))
    assert err.value.status_code == 503


def test_api_text_rejects_legacy_cached_score(monkeypatch):
    import server

    class Coalescer:
        async def compute(self, key, fn):
            assert key["generation_contract"] == server._GENERATION_CONTRACT
            return {"source": "cache", "result": {
                "source": "ai_model", "text": "old",
                "quality_score": 98}}

    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", object())
    monkeypatch.setattr(server, "_get_async_coalescer", lambda: Coalescer())
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_platform_optimization_awareness", lambda req: "")
    req = server.ApiGenerateTextRequest(mode="content", topic="Paper Lanterns",
                                        platform="instagram")
    with pytest.raises(HTTPException) as err:
        asyncio.run(server.api_generate_text(req, _key={}))
    assert err.value.status_code == 503


def test_api_content_fresh_copy_is_model_text_without_fake_scores(monkeypatch):
    import server
    import ai_model.generation as generation
    import ai_model.request_intelligence as ri

    brief = SimpleNamespace(
        tone="authentic", hashtags_target=0, ai_disclosure=False,
        to_dict=lambda: {})

    class Agent:
        def run(self, request):
            return SimpleNamespace(
                source="model", hook="Paper lanterns by the harbor",
                body="An instrumental for a quiet night",
                cta="Listen to Paper Lanterns")

    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(generation, "build_context",
                        lambda *a, **kw: SimpleNamespace(brief=brief, awareness=""))
    monkeypatch.setattr(ri, "apply_disclosure", lambda caption, brief: caption)
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_get_storage_mode", lambda: "live")
    req = server.ApiGenerateContentRequest(
        platform="instagram", topic="Paper Lanterns", tone="authentic",
        artistProfileId="bypass-cache", include_hashtags=False)
    result = asyncio.run(server.api_generate_content(req, _key={}))
    assert result["source"] == "model"
    assert result["provenance"]["script"]["checkpoint_inference"] is True
    assert "Paper lanterns by the harbor" in result["caption"]
    assert "quality_score" not in result and "confidence" not in result


def test_alias_media_bodies_mark_asset_identifiers_as_specs(monkeypatch):
    import server

    monkeypatch.setattr(server, "_model_ready", False)
    monkeypatch.setattr(server, "_visual_spec_agent", None)
    monkeypatch.setattr(server, "_script_agent", None)
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    req = server.MaxcoreMediaRequest(
        step={"params": {"slots": [{"id": "cover", "platform": "instagram"}]}},
        inputs={"normalized": {"semantic": {"topic": "Paper Lanterns"}}})
    for handler in (server.maxcore_generate_image, server.maxcore_generate_audio,
                    server.maxcore_generate_video):
        result = asyncio.run(handler.__wrapped__(req, _key={}))
        assert result["kind"] == "specification"
        assert result["outputs"][0]["asset_status"] == "spec_only"
        assert result["outputs"][0]["url"].startswith("asset://")


def test_live_awareness_media_routes_reject_ownerless_jobs_before_rendering(monkeypatch):
    import server
    import inspect
    from fastapi import Request
    monkeypatch.setattr(server, "_model_ready", False)
    monkeypatch.setattr(server, "_live_serving_model", None)
    def forbidden(*args, **kwargs):
        raise AssertionError("Unavailable route must not fabricate a media job or render")
    monkeypatch.setattr(server, "_job_write", forbidden)
    monkeypatch.setattr(server, "_render_audio_from_dataset", forbidden)
    requests = (
        (server.api_generate_audio, server.ApiGenerateAudioRequest(prompt="Piano music")),
        (server.api_generate_image, server.ApiGenerateImageRequest(prompt="Quiet harbor")),
        (server.api_generate_video, server.ApiGenerateVideoRequest(idea="Quiet harbor")),
    )
    for handler, request in requests:
        transport = {"request": Request({"type": "http", "headers": [],
                     "client": ("127.0.0.1", 1)})} if "request" in inspect.signature(handler).parameters else {}
        with pytest.raises(HTTPException) as error:
            asyncio.run(handler(request, _key={}, **transport))
        assert error.value.status_code == 403
        assert error.value.detail == "Authenticated private owner required for generated media"


def test_audio_explicit_direction_reaches_synth_and_avoids_genre_pool(monkeypatch, tmp_path):
    import server
    import storage_client

    class Storage:
        def get(self, key):
            if key == "mb:dataset:audio:meta":
                return {"num_chunks": 1, "index": [
                    {"idx": 3, "bpm": 126.9, "key": "G major", "genres": ["hip-hop"]}]}
            raise AssertionError("explicit piano/calm request must not fetch pool bytes")

    monkeypatch.setattr(storage_client, "get_storage", lambda: Storage())
    monkeypatch.setattr(server, "_UPLOADS_PATH", tmp_path)
    captured = {}

    def synth(job_id, bpm, key, **kwargs):
        captured.update({"bpm": bpm, "key": key, **kwargs})
        raise RuntimeError("stop before media encoding")

    monkeypatch.setattr(server, "_render_audio_clip", synth)
    with pytest.raises(RuntimeError, match="stop before media encoding"):
        server._render_audio_from_dataset(
            "piano", 82, "C minor", 4, {
                "target_bpm": 82, "target_key": "C minor",
                "preferred_genres": ["hip-hop", "dance"],
                "preferred_mood": "calm", "explicit_mood": True,
                "explicit_targets": True, "prompt": "Mellow piano instrumental with soft drums",
                "instrument": "piano"})
    assert captured["bpm"] == 82
    assert captured["key"] == "C minor"
    assert captured["mood"] == "calm"
    assert captured["instrument"] == "piano"
    assert captured["prompt"] == "Mellow piano instrumental with soft drums"


def test_audio_synth_receives_actual_instrument_and_prompt(monkeypatch):
    import server
    import ai_model.audio.digital_gpu_synth as synth

    captured = {}

    def render(**kwargs):
        captured.update(kwargs)
        raise RuntimeError("stop before waveform rendering")

    monkeypatch.setattr(synth, "render_audio_clip", render)
    with pytest.raises(RuntimeError, match="stop before waveform rendering"):
        server._render_audio_clip(
            "test", 82, "C minor", 4, genre="hip-hop", mood="calm",
            prompt="Mellow piano instrumental with soft drums", instrument="piano")
    assert captured["genre"] == "hip-hop"
    assert captured["bpm"] == 82 and captured["key"] == "C minor"
    assert all(text in captured["mood"] for text in (
        "calm", "piano", "Mellow piano instrumental with soft drums"))


def test_audio_reference_body_rejects_unfulfillable_piano_direction():
    import server

    req = server.ApiGenerateAudioRequest(
        reference_sample_idx=3, prompt="Mellow piano with soft drums",
        genre="hip-hop", mood="calm")
    with pytest.raises(HTTPException) as err:
        asyncio.run(server.api_generate_audio.__wrapped__(req, _key={}))
    assert err.value.status_code == 422


@pytest.mark.parametrize(("request_mood", "expected_mood"), [
    ("calm", "calm"), (None, "mellow"),
])
def test_audio_internal_body_caller_mood_and_targets_beat_fast_priors(
        monkeypatch, tmp_path, request_mood, expected_mood):
    import server
    import ai_model.request_intelligence as ri
    import ai_model.generation as generation
    import ai_model.isolated_audio as isolated
    import ai_model.media_contract as contract
    from contextlib import nullcontext

    seen = {}
    rendered_requests = []
    monkeypatch.setattr(server, "_active_jobs", {})
    monkeypatch.setattr(server, "_model_ready", False)
    jobs_path = tmp_path / "jobs"
    uploads_path = tmp_path / "uploads"
    jobs_path.mkdir()
    uploads_path.mkdir()
    monkeypatch.setattr(server, "_JOBS_DIR", str(jobs_path))
    monkeypatch.setattr(server, "_UPLOADS_PATH", uploads_path)
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    monkeypatch.setattr(server, "_extract_awareness_genres", lambda text: ["dance"])
    monkeypatch.setattr(server, "_extract_awareness_moods", lambda text: ["vibrant"])
    monkeypatch.setattr(server, "_fw_ingest_audio_render", lambda *args: None)
    monkeypatch.setattr(server, "_get_gpu_pool", lambda: SimpleNamespace(spawn_sync=lambda *args: nullcontext()))

    class Thread:
        def __init__(self, target, name=None, **kwargs):
            self.target, self.name = target, name

        def start(self):
            if self.name and self.name.startswith("ApiAudioJob-"):
                self.target()

        def join(self, **kwargs):
            pass

    monkeypatch.setattr(server.threading, "Thread", Thread)
    brief = SimpleNamespace(tempo="fast", mood="vibrant", tone="vibrant",
                            to_dict=lambda: {
                                "producer_metadata": {"mood": "vibrant", "energy": 0.9}})
    monkeypatch.setattr(ri, "build_brief", lambda **kw: brief)
    monkeypatch.setattr(generation, "extract_technique",
                        lambda **kw: SimpleNamespace(tempo=130, key="G major",
                                                     to_dict=lambda: {"energy": 0.9}))
    monkeypatch.setattr(contract, "render_with_budget", lambda render, **kw: render())

    def render(exports, request, path, **kwargs):
        rendered_requests.append(request)
        seen.update(request.get("opts") or {})
        output = path / "audio_test.mp3"
        output.write_bytes(b"isolated generated audio fixture")
        return {"url": "/uploads/audio_test.mp3", "waveform_source": "digital_gpu_synthesis"}

    monkeypatch.setattr(isolated, "render_isolated", render)
    req = server.ApiGenerateAudioRequest(
        prompt="Mellow piano instrumental with soft drums", genre="hip-hop",
        mood=request_mood, target_bpm=82, target_key="C minor",
        duration=4, instrument="piano")
    owner_token = server._request_job_owner.set("audio-fixture-owner")
    try:
        result = asyncio.run(server.api_generate_audio(req, _key={}))
    finally:
        server._request_job_owner.reset(owner_token)
    job = server._job_read(result["job_id"])
    assert rendered_requests, "the isolated renderer was not invoked by the completed job"
    assert seen.get("prompt") == req.prompt, (
        f"renderer options omitted the caller prompt; request={rendered_requests[-1]!r}"
    )
    assert seen["instrument"] == "piano"
    assert seen["preferred_mood"] == expected_mood
    assert seen["target_bpm"] == 82 and seen["target_key"] == "C minor"
    assert seen["explicit_targets"] is True
    assert job["status"] == "done"
    assert result["intelligence"]["producer_metadata"] == {
        "mood": expected_mood, "energy": None}
    assert "intelligence" not in job, "request intelligence is returned but not persisted"
    assert "technique" not in job


def test_daw_and_social_model_failures_are_service_unavailable(monkeypatch):
    import server

    class Agent:
        def run(self, request):
            raise RuntimeError("checkpoint unavailable")

    async def ready():
        return None

    async def in_thread(fn):
        return fn()

    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(server, "_in_thread", in_thread)
    monkeypatch.setattr(server, "_merged_awareness_for", lambda req: "")
    monkeypatch.setattr(server, "_effective_awareness", lambda *args: "")
    for handler, req in (
        (server.platform_daw_generate, server.PlatformDAWRequest(user_id="artist")),
        (server.platform_social_generate, server.PlatformSocialRequest(
            user_id="artist", topic="Paper Lanterns")),
    ):
        with pytest.raises(HTTPException) as err:
            asyncio.run(handler(req, _key={}))
        assert err.value.status_code == 503
