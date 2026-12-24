import unittest

from ai_model.awareness import bind
from ai_model.generation.plan import GenerationPlan, storage_metadata
from ai_model.generation.metadata_contract import classify_generation_request
from ai_model.generation.whiteboard import GenerationWhiteboard
from test_generation_route_bindings import snapshot


class GenerationWhiteboardTests(unittest.TestCase):
    def test_active_plan_is_only_retained_in_memory_and_is_cleared(self):
        board = GenerationWhiteboard(max_active=1)
        plan = object()
        metadata = classify_generation_request(
            "/api/platform/social/generate", "text", {"platform": "instagram"},
        )
        board.retain("job-1", plan, metadata)
        self.assertIs(board.get("job-1"), plan)
        self.assertEqual(board.get_metadata("job-1")["domain"], "social_media")
        self.assertTrue(board.clear("job-1"))
        self.assertIsNone(board.get("job-1"))
        self.assertIsNone(board.get_metadata("job-1"))
        self.assertEqual(board.size(), 0)

    def test_active_workspace_capacity_is_bounded(self):
        board = GenerationWhiteboard(max_active=1)
        board.retain("job-1", object())
        with self.assertRaisesRegex(RuntimeError, "capacity is full"):
            board.retain("job-2", object())
        board.clear("job-1")
        board.retain("job-2", object())

    def test_job_identity_is_validated(self):
        board = GenerationWhiteboard()
        for job_id in ("", "../other", "has space"):
            with self.subTest(job_id=job_id), self.assertRaises(ValueError):
                board.retain(job_id, object())

    def test_durable_metadata_does_not_copy_the_user_request(self):
        with bind(snapshot()):
            plan = GenerationPlan.from_request(
                {"topic": "private user prompt", "awareness": "private direction"},
                "text",
                "checkpoint",
            )
        stored = storage_metadata(plan)
        self.assertNotIn("request", stored)
        self.assertNotIn("seed", stored)
        self.assertNotIn("topic", stored)
        self.assertNotIn("awareness", stored)
        self.assertNotIn("private user prompt", repr(stored))


if __name__ == "__main__":
    unittest.main()
