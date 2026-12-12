from __future__ import annotations

import asyncio
import json
import time
import unittest
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import Mock, patch

import server
from ai_model.awareness import Snapshot
from ai_model.awareness.engine import DOMAINS, canonical
from ai_model.generation.parallel_script_engine import (
    ParallelScriptEngine,
    ScriptBundleRequest,
)


def text_response(req):
    return SimpleNamespace(
        hook="This drop is different.",
        body="Built for the late-night crowd that keeps the city awake.",
        cta="Stream it now.",
        source="fake-model",
    )


def visual_response(req):
    return SimpleNamespace(
        thumbnail_prompt="Neon-lit artist portrait with motion blur",
        layout="vertical_9_16",
        color_scheme="dark_neon",
    )


def awareness_snapshot():
    now = time.time()
    domains, health = {}, {}
    for domain in DOMAINS:
        source = domain + "-parallel-fixture"
        text = domain + " observed parallel script signal"
        citation = "https://example.org/" + domain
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
        "secondary": {
            "features_observed_at": now,
            "music_features": {"global": {"bpm_median": 98, "measured_previews": 3}},
        },
    }
    document["id"] = sha256(canonical(document).encode()).hexdigest()
    return Snapshot.parse(document, now=now)


class ParallelScriptEndpointTests(unittest.TestCase):
    def setUp(self):
        self.previous = server._parallel_script_engine
        server._parallel_script_engine = ParallelScriptEngine(
            text_runner=text_response,
            visual_runner=visual_response,
            cache_ttl_seconds=0,
        )

    def tearDown(self):
        server._parallel_script_engine = self.previous

    def test_routes_are_registered(self):
        paths = {getattr(route, "path", "") for route in server.app.routes}
        self.assertIn("/api/generate/scripts/parallel", paths)
        self.assertIn("/api/generate/scripts/parallel/status", paths)

    def test_decorated_endpoint_pins_plan_and_snapshot(self):
        snapshot = awareness_snapshot()
        engine = SimpleNamespace(current_snapshot=Mock(return_value=snapshot))
        with patch("ai_model.awareness.engine.get_engine", return_value=engine):
            request = server.ApiParallelScriptRequest(
                idea="Midnight Drive",
                platform="tiktok",
                goal="streams",
                tone="cinematic",
                genre="phonk",
            )
            result = asyncio.run(server.api_generate_parallel_scripts(request))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["snapshot_id"], snapshot.id)
        self.assertEqual(result["generation_plan"]["modality"], "campaign")
        self.assertEqual(result["validation"]["status"], "not_evaluated")

    def test_handler_returns_linked_bundle(self):
        request = server.ApiParallelScriptRequest(
            idea="Midnight Drive",
            platform="tiktok",
            goal="streams",
            tone="cinematic",
            genre="phonk",
        )
        # The route decorator owns plan and awareness binding. This test checks
        # the handler's own request/response wiring.
        result = asyncio.run(
            server.api_generate_parallel_scripts.__wrapped__(request)
        )
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["summary"]["completed"], ["audio", "image", "text", "video"])
        self.assertEqual(result["scripts"]["text"]["content"]["hook"], "This drop is different.")
        self.assertIn("renderer_request", result["scripts"]["video"]["content"])


if __name__ == "__main__":
    unittest.main()
