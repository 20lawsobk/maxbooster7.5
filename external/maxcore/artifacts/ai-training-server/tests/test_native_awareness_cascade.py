"""Regression coverage for awareness at native MaxCore consumer seams."""

import asyncio
from contextlib import contextmanager
from hashlib import sha256
import json
from pathlib import Path
from types import SimpleNamespace
import time

import pytest

import server
from ai_model.awareness import Snapshot
from ai_model.awareness.engine import DOMAINS, canonical
from ai_model.generation import campaign
from ai_model.generation.live_serving import LiveServingModel
from ai_model.agents.script_agent import ScriptAgent, ScriptRequest
from ai_model.agents.distribution_agent import DistributionAgent
from ai_model.generation.plan import GenerationPlan, active_plan


@contextmanager
def planned(request, modality="text"):
    token = active_plan.set(GenerationPlan.from_request(request, modality))
    try:
        yield
    finally:
        active_plan.reset(token)


def agent_response(model, request):
    with planned(request):
        return ScriptAgent(model).run(request)


def _run(coro):
    return asyncio.run(coro)


def _fresh_snapshot():
    now = time.time()
    domains, health = {}, {}
    for domain in DOMAINS:
        source = f"{domain}-test-source"
        citation = f"https://example.org/{domain}"
        text = f"{domain} observed music trend"
        row = {
            "source": source,
            "text": text,
            "citation": citation,
            "observed_at": now,
            "value": 10,
            "score": 0.5,
            "metric": "rank",
        }
        row["id"] = sha256(canonical([source, citation, text]).encode()).hexdigest()
        domains[domain] = [row]
        health[source] = {"ok": True, "domain": domain, "observed_at": now}
    document = {
        "schema": 1,
        "created_at": now,
        "expires_at": now + 600,
        "domains": domains,
        "source_health": health,
        "ranking": "digital_gpu_awareness_software:v1;stable-id-ties;seed=0",
        "secondary": {},
    }
    document["id"] = sha256(canonical(document).encode()).hexdigest()
    return Snapshot.parse(document, now=now)


def test_native_profile_discovery_route_reads_local_index_without_external_search(monkeypatch):
    from fastapi.testclient import TestClient

    candidate = {
        "source": "youtube_feed",
        "platform": "youtube",
        "text": "A classical violin performance",
        "profile_citation": "https://www.youtube.com/channel/UC123",
        "post_citation": "https://www.youtube.com/watch?v=abcdefghijk",
        "status": "insufficient_evidence",
        "quality_potential_score": None,
        "missing_metrics": ["creativeQuality"],
    }

    class Engine:
        def status(self):
            return {
                "latest_scan_health": {
                    "youtube_feed": {"profile_candidates": [candidate]},
                },
                "profile_sourcing": {
                    "platforms": {"youtube": {"status": "public_feed_configured"}},
                },
                "source_scan_state": "complete",
                "snapshot_id": "scan-snapshot",
                "snapshot_ready": True,
            }

        def discovery_observations(self):
            return []

    monkeypatch.setattr("ai_model.awareness.get_engine", lambda: Engine())
    route = next(
        row for row in server.app.routes
        if getattr(row, "path", None) == "/api/awareness/unified/profile-discover"
    )
    dependency = route.dependant.dependencies[0].call
    server.app.dependency_overrides[dependency] = lambda: {"scopes": ["generate"]}
    try:
        response = TestClient(server.app).post(
            "/api/awareness/unified/profile-discover",
            json={"platforms": ["youtube"]},
        )
    finally:
        server.app.dependency_overrides.pop(dependency, None)
    assert response.status_code == 200
    result = response.json()
    assert result["mode"] == "native_local_profile_observatory"
    assert result["external_search_provider"] is None
    assert result["source_scan_state"] == "complete"
    assert result["scan_mode"] == "scheduled_read_only_source_scan"
    assert result["indexed_observation_count"] == 1
    assert result["matched_observation_count"] == 1
    assert result["observations"][0]["quality_potential_score"] is None


def test_native_request_models_preserve_structured_and_direction_context():
    ad = server.AdGenerateRequest(
        user_id="artist-1",
        product="Real Release",
        platform="instagram",
        awareness={"contextString": "[HIGH] real caller signal"},
        description="A dark release trailer",
        prompt_url="",
        instruction="Keep the voice understated",
        extra_context="Recorded live",
        content_themes=["craft"],
        intent={"goal": "distinctive-intent-482"},
        direction={"preserve": "distinctive-direction-731"},
        context={"campaignId": "distinctive-context-956"},
    )
    extension = server.ApiVideoExtendRequest(
        source="job-1",
        awareness={"contextString": "[HIGH] continue the same visual story"},
        description="Continue after the reveal",
        instruction="Hold the blue palette",
    )
    optimize = server.ApiOptimizeScriptRequest.model_validate({
        "idea": "Organic release discovery",
        "platform": "instagram",
        "intent": "improve-retention-distinctive",
        "direction": {"preserve": "headline-distinctive"},
        "context": {"campaignId": "organic-campaign-distinctive"},
    })

    assert json.loads(ad.awareness) == {"contextString": "[HIGH] real caller signal"}
    assert ad.awareness_provenance == {"contextString": "[HIGH] real caller signal"}
    assert ad.description == "A dark release trailer"
    assert ad.extra_context == "Recorded live"
    assert ad.intent == {"goal": "distinctive-intent-482"}
    assert ad.direction == {"preserve": "distinctive-direction-731"}
    assert ad.context == {"campaignId": "distinctive-context-956"}
    assert json.loads(extension.awareness) == {"contextString": "[HIGH] continue the same visual story"}
    assert extension.instruction == "Hold the blue palette"
    assert optimize.intent == "improve-retention-distinctive"
    assert optimize.direction == {"preserve": "headline-distinctive"}
    assert optimize.context == {"campaignId": "organic-campaign-distinctive"}


def test_social_route_delivers_structured_envelope_to_agents(monkeypatch):
    seen = []

    class Agent:
        def run(self, request):
            seen.append(request)
            if hasattr(request, "idea"):
                return SimpleNamespace(
                    hook="real hook", body="real body", cta="real cta",
                    source="model",
                )
            return SimpleNamespace(
                caption="real caption", hashtags=["#real"],
                posting_time="18:00",
            )

    async def ready():
        return None

    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(server, "_distribution_agent", Agent())
    monkeypatch.setattr(server, "_fw_ingest", lambda *args, **kwargs: None)
    curriculum_reads = []

    def available_curriculum():
        return SimpleNamespace(
            get_top_performers=lambda user_id, **_kwargs: (
                curriculum_reads.append(user_id) or []
            )
        )

    monkeypatch.setattr("storage_client.get_curriculum_client", available_curriculum)

    # Construct the real Pydantic route model from a JSON-shaped payload.
    req = server.PlatformSocialRequest.model_validate({
        "user_id": "artist-structured",
        "platform": "instagram",
        "topic": "real release",
        "intent": {"goal": "distinctive-intent-482"},
        "direction": {"preserve": "distinctive-direction-731"},
        "context": {"campaignId": "distinctive-context-956"},
        "awareness": {"contextString": "[HIGH] distinctive-awareness-214"},
    })

    result = _run(server.platform_social_generate(req, _key={}))

    assert result["success"] is True
    assert curriculum_reads == ["artist-structured"]
    assert len(seen) == 2
    for consumed in seen:
        assert '"goal":"distinctive-intent-482"' in consumed.awareness
        assert '"preserve":"distinctive-direction-731"' in consumed.awareness
        assert '"campaignId":"distinctive-context-956"' in consumed.awareness
        assert "distinctive-awareness-214" in consumed.awareness
        assert "{'goal':" not in consumed.awareness  # no Python repr injection


def test_social_route_generates_from_live_awareness_without_trained_candidate(monkeypatch):
    snapshot = _fresh_snapshot()
    model = LiveServingModel()
    model.pin = lambda *args, **kwargs: (_ for _ in ()).throw(
        AssertionError("live-awareness text must not require a trained release pin")
    )
    class NoCheckpointGeneration:
        def generate(self, *_args, **_kwargs):
            raise AssertionError("live-awareness social copy must use its pinned snapshot composer")

    engine = SimpleNamespace(current_snapshot=lambda: snapshot)
    monkeypatch.setattr("ai_model.awareness.engine.get_engine", lambda: engine)
    monkeypatch.setattr(server, "_model_ready", False)
    monkeypatch.setattr(server, "_model_init_error", "no certified candidate")
    monkeypatch.setattr(server, "_live_serving_model", model)
    monkeypatch.setattr(server, "_script_agent", ScriptAgent(NoCheckpointGeneration()))
    monkeypatch.setattr(server, "_distribution_agent", DistributionAgent(NoCheckpointGeneration()))
    monkeypatch.setattr(server, "_build_personalized_tone", lambda _user, _platform, tone: tone)
    monkeypatch.setattr(server, "_request_live_learning_check", lambda: True)
    monkeypatch.setattr(server, "_fw_ingest", lambda *args, **kwargs: None)
    monkeypatch.setenv("MAXCORE_SERVING_RELEASE", "live-awareness")

    async def trained_checkpoint_guard_must_not_run():
        raise AssertionError("live-awareness route must not wait for trained weights")

    monkeypatch.setattr(server, "_wait_for_model_ready", trained_checkpoint_guard_must_not_run)
    req = server.PlatformSocialRequest.model_validate({
        "user_id": "live-social-owner",
        "platform": "tiktok",
        "topic": "Midnight Signals single release",
        "tone": "authentic",
        "goal": "engagement",
        "include_hashtags": True,
        "num_variants": 1,
    })

    result = _run(server.platform_social_generate(req, _key={"scopes": ["generate"]}))

    assert result["success"] is True
    assert result["model_ready"] is False
    assert result["generation_mode"] == "live_awareness"
    assert result["checkpoint_inference"] is False
    variant = result["variants"][0]
    assert variant["source"] == "live_awareness"
    assert variant["caption"].strip()
    assert variant["hook"].strip()
    assert variant["body"].strip()
    assert variant["cta"].strip()
    assert "a authentic" not in variant["caption"].lower()


def test_live_report_payload_conditions_real_agent_without_metadata_leak():
    prompts = []

    class LeakingModel:
        def generate(self, prompt, **kwargs):
            prompts.append(prompt)
            return (
                '<STAGE_HOOK>{"audienceAction":"save"} malformed direction metadata'
                "<STAGE_BODY>DIRECTION control metadata leaked into visible generated copy."
                "<STAGE_CTA>Save this post today.</STAGE_CTA>"
            )

    request = server.PlatformSocialRequest.model_validate({
        "user_id": "live-review",
        "platform": "instagram",
        "topic": "Signal Lantern release",
        "tone": "inspirational",
        "goal": "engagement",
        "instruction": "Open with SIGNAL LANTERN 47",
        "intent": {"audienceAction": "save this post after reading"},
        "direction": {
            "openingPhrase": "SIGNAL LANTERN 47",
            "voice": "inspirational and concise",
        },
        "context": {
            "campaignId": "signal-lantern-live-review",
            "audience": "independent music fans",
        },
        "awareness": {
            "contextString": "[HIGH] Instagram saves indicate lasting interest",
        },
    })
    awareness = server._merged_awareness_for(request)
    # A leaking candidate must fail before any visible response is delivered;
    # awareness/templates cannot replace a failed checkpoint candidate.
    with pytest.raises(ValueError, match="readability check"):
        agent_response(LeakingModel(), ScriptRequest(
            idea=request.topic, platform=request.platform,
            goal=request.goal, tone=request.tone, awareness=awareness,
        ))

    assert prompts
    prompt = prompts[0]
    assert "SIGNAL LANTERN 47" in prompt
    assert "save this post after reading" in prompt
    assert "independent music fans" in prompt
    assert "audienceAction" not in prompt
    assert "campaignId" not in prompt
    assert "CONTROL_" not in prompt
    assert not any(line.lstrip().startswith("{") for line in prompt.splitlines())


@pytest.mark.parametrize(
    ("instruction", "expected"),
    [
        ("Open with the exact phrase ORBIT GLASS 82", "ORBIT GLASS 82"),
        ('Begin the hook with the exact phrase "VELVET COMET 19".', "VELVET COMET 19"),
    ],
)
def test_real_agent_honors_exact_opening_wording(instruction, expected):
    class Model:
        def generate(self, prompt, **kwargs):
            return (
                "<STAGE_HOOK>A distinct native hook for this release."
                "<STAGE_BODY>A complete body that invites intentional listening."
                "<STAGE_CTA>Save this for release day.</STAGE_CTA>"
            )

    request = server.PlatformSocialRequest.model_validate({
        "user_id": "opening-review",
        "platform": "instagram",
        "topic": "Independent release",
        "instruction": instruction,
    })
    response = agent_response(Model(), ScriptRequest(
        idea=request.topic,
        platform=request.platform,
        goal=request.goal,
        tone=request.tone,
        awareness=server._merged_awareness_for(request),
    ))

    assert response.source == "model_composed"
    assert response.hook.startswith(expected)
    assert "the exact phrase" not in response.hook.lower()


@pytest.mark.parametrize(
    "required",
    [
        ["COPPER ECHO 63"],
        ["NORTH STAR CASSETTE", "ROOM 28 SESSION"],
    ],
)
def test_real_agent_honors_structured_must_include_list(required):
    class Model:
        def generate(self, prompt, **kwargs):
            return (
                "<STAGE_HOOK>A distinct native hook for this release."
                "<STAGE_BODY>A complete body that invites intentional listening."
                "<STAGE_CTA>Save this for release day.</STAGE_CTA>"
            )

    request = server.PlatformSocialRequest.model_validate({
        "user_id": "must-include-review",
        "platform": "instagram",
        "topic": "Independent release",
        "direction": {
            "mustInclude": required,
            "voice": "concise and welcoming",
        },
        "awareness": {
            "contextString": "[HIGH] Instagram saves indicate lasting interest",
        },
    })
    response = agent_response(Model(), ScriptRequest(
        idea=request.topic,
        platform=request.platform,
        goal=request.goal,
        tone=request.tone,
        awareness=server._merged_awareness_for(request),
    ))

    visible = " ".join((response.hook, response.body, response.cta))
    assert response.source == "model_composed"
    for phrase in required:
        assert phrase in visible
    assert "mustInclude" not in visible
    assert "CONTROL_" not in visible


def test_max_knowledge_assistant_remains_local_exempt_source():
    workspace = Path(__file__).resolve().parents[5]
    contract = (workspace / "server/lib/aiSource.ts").read_text(encoding="utf-8")
    assistant = (
        workspace / "server/services/maxAssistantService.ts"
    ).read_text(encoding="utf-8")

    assert 'sole exception being "Max"' in contract
    assert "answers from its local knowledge base" in contract
    assert "maxcoreDomainAdapter" not in assistant
    assert "pythonAIService" not in assistant


def test_daw_agents_receive_effective_awareness(monkeypatch):
    seen = []

    class Agent:
        def run(self, request):
            seen.append(request)
            return SimpleNamespace(
                hook="hook", body="body", cta="cta", source="model",
                thumbnail_prompt="visual", color_scheme="blue", layout="wide",
            )

    async def ready():
        return None

    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_script_agent", Agent())
    monkeypatch.setattr(server, "_visual_spec_agent", Agent())
    monkeypatch.setattr(server, "_fw_ingest", lambda *args, **kwargs: None)
    req = server.PlatformDAWRequest(
        user_id="artist-1",
        genre="r&b",
        mood="dark",
        awareness="[HIGH] real audience prefers sparse arrangements",
        instruction="Write in first person",
    )

    result = _run(server.platform_daw_generate(req, _key={}))

    assert result["source"] == "model"
    assert len(seen) == 2
    for consumed in seen:
        assert "[HIGH] real audience prefers sparse arrangements" in consumed.awareness
        assert "first person" in consumed.awareness.lower()
        assert consumed.awareness  # includes MaxCore's real platform layer too


def test_distribution_agent_receives_effective_awareness(monkeypatch):
    seen = []

    class Agent:
        def run(self, request):
            seen.append(request)
            return SimpleNamespace(
                caption="pitch", hashtags=["#real"], source="model",
            )

    async def ready():
        return None

    monkeypatch.setattr(server, "_wait_for_model_ready", ready)
    monkeypatch.setattr(server, "_model_ready", True)
    monkeypatch.setattr(server, "_distribution_agent", Agent())
    monkeypatch.setattr(server, "_fw_ingest", lambda *args, **kwargs: None)
    req = server.PlatformDistributionRequest(
        user_id="artist-1",
        track_title="Real Song",
        awareness="[HIGH] playlist editors prefer concise pitches",
        instruction="Lead with the live instrumentation",
    )

    result = _run(server.platform_distribution_plan(req, _key={}))

    assert result["source"] == "model"
    assert len(seen) == 1
    assert "[HIGH] playlist editors prefer concise pitches" in seen[0].awareness
    assert "live instrumentation" in seen[0].awareness.lower()


def test_audio_job_identity_contains_effective_awareness():
    source = __import__("inspect").getsource(server.api_generate_audio)
    assert '"awareness":  _effective_audio_awareness' in source
    assert "_effective_awareness(" in source


def test_platform_video_coalescer_uses_consumed_awareness():
    source = __import__("inspect").getsource(server.platform_video_generate)
    assert '"awareness": _vid_awareness' in source
    assert "_vid_awareness = _effective_awareness(" in source
    assert "awareness=_vid_aw" in source


def test_campaign_script_backend_receives_canonical_slot_and_caller_awareness():
    from ai_model.awareness import bind
    from test_generation_route_bindings import snapshot

    seen = []

    def script_backend(request):
        seen.append((request, active_plan.get()))
        return SimpleNamespace(hook="A genuine backend hook", body="A genuine backend body",
                               cta="Listen to the release", source="model")

    scan = snapshot()
    with bind(scan):
        result = campaign.build_campaign(
            title="Real Song", artist="Real Artist", platforms=["tiktok"],
            tone="quiet", genre="r&b", awareness="[HIGH] real caller campaign signal",
            script_fn=script_backend,
        )

    assert result["summary"]["total_posts"] == len(seen) == 15
    assert active_plan.get() is None
    assert len({plan.plan_hash for _, plan in seen}) == 15
    for request, plan in seen:
        assert "[HIGH] real caller campaign signal" in request.awareness
        assert '"platform":"tiktok"' in request.awareness
        assert scan.id in request.awareness
        assert plan.snapshot_hash == scan.id
        assert plan.to_dict()["request"]["campaign_slot"] == request.variant_idx
