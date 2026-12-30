"""The real server with the trained creative model in its model slot."""
import asyncio
import os
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from ai_model import studio
from ai_model.studio import engine as engines, media
from ai_model.studio.engine import StudioUnavailable
from ai_model.studio.model import set_current

pytestmark = pytest.mark.skipif(not engines.node_binary(), reason="Node.js runs the creative model")

SLOT = ("_live_serving_model", "_creative_model", "_script_agent", "_visual_spec_agent", "_distribution_agent",
        "_optimization_agent", "_image_engine", "_model_ready", "_trained_checkpoint_loaded", "_tokenizer",
        "_model_init_error", "_serving_release_status", "_model_config", "_fast_model_status", "_fast_model_service")


@pytest.fixture
def server(monkeypatch, tmp_path):
    import server as real
    from ai_model import awareness
    from ai_model.agents.distribution_agent import DistributionAgent
    from ai_model.agents.script_agent import ScriptAgent
    from ai_model.agents.visual_spec_agent import VisualSpecAgent
    from ai_model.generation.live_serving import LiveServingModel
    from ai_model.image import image_engine

    monkeypatch.setenv("MAXCORE_STUDIO", "on")
    monkeypatch.setenv("MAXCORE_STUDIO_DIR", str(tmp_path / "models"))
    monkeypatch.setenv("MAXCORE_SERVING_RELEASE", "live-awareness")
    monkeypatch.setattr(awareness, "current_snapshot", lambda: None)
    monkeypatch.setattr(image_engine, "_UPLOADS_DIR", tmp_path / "images")
    for name in SLOT:
        monkeypatch.setattr(real, name, getattr(real, name), raising=False)
    slot = LiveServingModel()
    real._live_serving_model = real._creative_model = slot
    real._script_agent, real._visual_spec_agent = ScriptAgent(slot), VisualSpecAgent(slot)
    real._distribution_agent, real._image_engine = DistributionAgent(slot), image_engine.ImageEngine()
    assert real._install_studio() is True
    yield real
    set_current(None)
    studio.uninstall()


def call(handler, request, owner=None):
    import server as real

    async def run():
        real._request_job_owner.set(owner)
        return await handler(request, _key={"id": "test", "scopes": ["generate"]})
    return asyncio.run(run())


def test_the_service_starts_with_a_trained_model_and_says_so(server):
    state = server._generation_readiness(False)
    assert state["ready"] and state["trained_checkpoint_ready"]
    assert state["generation_mode"] == "trained_checkpoint"
    assert server._fast_model_status["loaded"] is True
    assert server._model_config["release"] == "maxcore-studio"
    from ai_model.capabilities import capabilities
    assert all(capabilities(kind)["trained"] is True for kind in ("image", "audio", "video"))


def test_posts_are_written_by_the_model(server):
    text = call(server.api_generate_text, server.ApiGenerateTextRequest(
        mode="content", topic="Midnight Sleeve", platform="instagram", tone="hype"))
    assert text["source"] in {"ai_model", "model_composed"} and text["checkpoint_inference"] is True
    assert "Midnight Sleeve" in text["text"]
    post = call(server.api_generate_content, server.ApiGenerateContentRequest(
        platform="tiktok", topic="my new single Night Drive, out Friday", tone="playful", variants=3))
    assert post["source"] in {"ai_model", "model_composed"}
    assert "out Friday" in post["caption"]
    assert len({v["caption"] for v in post["variants"]}) == 3


def test_a_question_is_not_passed_off_as_the_models_work(server):
    answer = call(server.api_generate_text, server.ApiGenerateTextRequest(
        mode="content", topic="Reconcile the ledger", platform="general",
        intent="Complete this assigned finance task. Return the work product, not a plan to do the work."))
    assert answer["source"] == "live_awareness" and answer["checkpoint_inference"] is False


def test_pictures_take_the_private_way_and_come_from_the_model(server):
    from fastapi import HTTPException
    request = server.ApiGenerateImageRequest(prompt="Ocean at dusk", slots=[{"id": "a", "platform": "instagram"}])
    with patch("ai_model.generation.private_assets.register_private_asset") as secured:
        made = call(server.api_generate_image, request, owner="artist-1")
    secured.assert_called_once()
    assert made["renderer_mode"] == "creative_model" and made["trained_modality_inference"] is True
    assert made["outputs"][0]["meta"]["engine"] == "maxcore-studio"
    assert made["creative_model_work"]["picture"]["scene"] == "ocean"
    with pytest.raises(HTTPException) as refused:
        call(server.api_generate_image, request)
    assert refused.value.status_code == 403


def test_when_the_model_cannot_answer_the_older_engines_do(server, monkeypatch):
    monkeypatch.setattr(engines.Engine, "ask", Mock(side_effect=StudioUnavailable("busy")))
    text = call(server.api_generate_text, server.ApiGenerateTextRequest(
        # A topic no other test asks for: a finished text is kept and would answer instead.
        mode="content", topic="Copper Morning", platform="instagram", tone="hype"))
    assert text["source"] == "live_awareness" and "Copper Morning" in text["text"]
    with patch("ai_model.generation.private_assets.register_private_asset"):
        made = call(server.api_generate_image, server.ApiGenerateImageRequest(prompt="Ocean at dusk"), owner="artist-1")
    assert made["outputs"][0]["url"] and made["renderer_mode"] == "procedural"
    assert made["trained_modality_inference"] is False


def test_song_words_are_a_song(server):
    made = call(server.platform_daw_generate, server.PlatformDAWRequest(user_id="artist-1", mode="lyrics", mood="dark"))
    assert "[Hook]" in made["output"]["body"] and "[Verse 1]" in made["output"]["body"]


def test_maxcores_training_loop_trains_this_model(server, monkeypatch):
    service = Mock()
    monkeypatch.delenv("MAXCORE_FAST_MODEL", raising=False)
    server._fast_model_service = None
    with patch("ai_model.studio.training.StudioTrainService", return_value=service) as made:
        server._start_fast_model_service()
    assert made.call_args.kwargs["on_ready"] is server._serve_studio
    assert made.call_args.kwargs["continuous"] is True
    service.start.assert_called_once()
    assert server._fast_model_service is service
    assert server._fast_model_status["loaded"] is True


def test_a_better_version_takes_over_while_the_service_runs(server, tmp_path):
    from ai_model.studio.model import StudioModel, current
    copy = tmp_path / "next.json"
    copy.write_text(studio.SHIPPED.read_text() + "\n")
    following = StudioModel(copy, {"run_id": "studio-next", "steps": 300})
    server._serve_studio(following.report, following)
    assert current() is following and media.active() == copy
    assert server._live_serving_model.status()["run_id"] == "studio-next"
    assert server._model_ready is True and server._fast_model_status["steps"] == 300


def test_without_the_model_everything_stays_as_it_was(server, monkeypatch):
    set_current(None)
    studio.uninstall()
    monkeypatch.setenv("MAXCORE_STUDIO", "off")
    server._live_serving_model.clear()
    server._model_ready = server._trained_checkpoint_loaded = False
    assert server._install_studio() is False
    assert server._generation_readiness(False)["generation_mode"] == "live_awareness"
    text = call(server.api_generate_text, server.ApiGenerateTextRequest(
        mode="content", topic="Midnight Sleeve", platform="instagram", tone="hype"))
    assert text["source"] == "live_awareness"
