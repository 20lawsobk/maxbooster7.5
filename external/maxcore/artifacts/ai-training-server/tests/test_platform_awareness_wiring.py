import ast
from pathlib import Path
import unittest
from types import SimpleNamespace

from ai_model.generation.orchestrator import merge_awareness
from ai_model.platform_optimization import (
    append_platform_optimization,
    platform_optimization_revision,
)

SERVER_PATH = Path(__file__).resolve().parents[1] / "server.py"


class PlatformAwarenessWiringTests(unittest.TestCase):
    def test_api_content_awareness_bus_contains_shared_platform_profile_once(self):
        request = SimpleNamespace(
            platform="TikTok",
            instruction="Make the first second impossible to ignore",
            extra_context="Promote the new single",
            content_themes=["release", "dance"],
            awareness="Live audience is saving short clips",
        )
        awareness = merge_awareness(request)
        self.assertEqual(awareness.count("[PLATFORM_OPTIMIZATION platform=tiktok"), 1)
        self.assertIn("watch_completion", awareness)
        self.assertIn("first_seconds", awareness)
        self.assertIn("First second impossible to ignore", awareness)

    def test_media_optimization_profile_covers_every_configured_social_platform(self):
        platforms = (
            "facebook", "instagram", "youtube", "tiktok",
            "threads", "google_business", "x", "linkedin",
        )
        for platform in platforms:
            with self.subTest(platform=platform):
                profile = append_platform_optimization("live context", platform)
                self.assertIn(f"[PLATFORM_OPTIMIZATION platform={platform} ", profile)
                self.assertEqual(platform_optimization_revision(platform), "2026-11-08.1")

    def test_media_profile_is_idempotent_and_accepts_platform_aliases(self):
        profile = append_platform_optimization("live context", "twitter")
        profile = append_platform_optimization(profile, "x")
        self.assertEqual(profile.count("[PLATFORM_OPTIMIZATION platform=x "), 1)
        meta_profile = append_platform_optimization("", "Meta")
        self.assertIn("[PLATFORM_OPTIMIZATION platform=facebook ", meta_profile)

    def test_non_social_targets_keep_existing_awareness(self):
        for platform in ("", "general", "music", "songwriting", "spotify"):
            with self.subTest(platform=platform):
                self.assertEqual(append_platform_optimization("live context", platform), "live context")
                self.assertIsNone(platform_optimization_revision(platform))

    def test_awareness_bus_rejects_platforms_outside_the_closed_set(self):
        with self.assertRaisesRegex(ValueError, "Unsupported social awareness platform"):
            merge_awareness(SimpleNamespace(platform="spotify", awareness=""))

    def test_media_generation_routes_apply_effective_platform_awareness(self):
        tree = ast.parse(SERVER_PATH.read_text())
        functions = {
            node.name: node for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        for name in (
            "platform_social_generate",
            "platform_video_generate",
            "maxcore_generate_video",
            "api_generate_image",
            "api_generate_audio",
            "_start_video_job",
            "api_video_extend",
            "api_video_generate_ai",
        ):
            with self.subTest(route=name):
                calls = [
                    node for node in ast.walk(functions[name])
                    if isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Name)
                    and node.func.id == "_effective_awareness"
                ]
                self.assertTrue(calls)
        content_calls = [
            node for node in ast.walk(functions["api_generate_content"])
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "_platform_optimization_awareness"
        ]
        self.assertTrue(content_calls)

    def test_all_8_suite_platforms_produce_distinct_optimization_blocks(self):
        suite_inputs = {
            "facebook": "facebook",
            "instagram": "instagram",
            "twitter": "x",
            "youtube": "youtube",
            "tiktok": "tiktok",
            "linkedin": "linkedin",
            "threads": "threads",
            "google_business": "google_business",
            "googlebusiness": "google_business",
        }
        seen_blocks = {}
        for incoming, canonical in suite_inputs.items():
            with self.subTest(incoming=incoming):
                block = append_platform_optimization("", incoming)
                self.assertIn(f"[PLATFORM_OPTIMIZATION platform={canonical} revision=2026-11-08.1]", block)
                self.assertEqual(platform_optimization_revision(incoming), "2026-11-08.1")
                seen_blocks[canonical] = block
        # All 8 canonical platforms must have distinct optimization profiles
        self.assertEqual(len(seen_blocks), 8)
        self.assertEqual(len(set(seen_blocks.values())), 8)

    def test_social_audio_and_video_responses_expose_profile_revision(self):
        tree = ast.parse(SERVER_PATH.read_text())
        functions = {
            node.name: node for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        for name in ("platform_social_generate", "api_poll_audio_job", "api_poll_video_job"):
            with self.subTest(route=name):
                keys = [
                    node.value for node in ast.walk(functions[name])
                    if isinstance(node, ast.Constant) and isinstance(node.value, str)
                ]
                self.assertIn("platform", keys)
                self.assertIn("platform_optimization_revision", keys)


if __name__ == "__main__":
    unittest.main()