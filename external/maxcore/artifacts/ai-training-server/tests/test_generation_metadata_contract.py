import json
import unittest
from uuid import uuid4

from ai_model.generation.metadata_contract import (
    GenerationMetadata,
    classify_generation_request,
    sanitize_generation_job_record,
    validate_metadata_header,
)


class GenerationMetadataContractTests(unittest.TestCase):
    def test_classifies_social_music_and_cross_domain_requests(self):
        social = classify_generation_request(
            "/api/platform/social/generate", "text",
            {"platform": "instagram", "topic": "release announcement"},
        )
        music = classify_generation_request(
            "/api/platform/daw/generate", "audio",
            {"genre": "jazz", "artist_name": "Example Artist"},
        )
        mixed = classify_generation_request(
            "/api/platform/social/generate", "text",
            {"platform": "tiktok", "genre": "soul"},
        )
        self.assertEqual(social.domain, "social_media")
        self.assertEqual(social.intent, "social_copy")
        self.assertEqual(music.domain, "music_career")
        self.assertEqual(music.intent, "music_creation")
        self.assertEqual(mixed.domain, "cross_domain")
        self.assertEqual(mixed.intent, "custom_request")

    def test_validates_request_identity_endpoint_domain_and_modality(self):
        request_id = str(uuid4())
        metadata = classify_generation_request(
            "/api/platform/social/generate", "text",
            {"platform": "instagram"}, request_id,
        )
        valid = validate_metadata_header(
            json.dumps(metadata.to_dict()), "/api/platform/social/generate",
        )
        self.assertEqual(valid.request_id, request_id)
        for payload, endpoint in (
            ({**metadata.to_dict(), "endpoint": "/api/elsewhere"}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "modality": "audio"}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "domain": "unknown"}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "domain": []}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "intent": []}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "schema_version": True}, "/api/platform/social/generate"),
            ({**metadata.to_dict(), "request_id": "not-a-uuid"}, "/api/platform/social/generate"),
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                validate_metadata_header(json.dumps(payload), endpoint)

    def test_job_journal_sanitizer_preserves_metadata_but_removes_original_request_fields(self):
        record = {
            "generation_metadata": {
                "request_id": str(uuid4()),
                "domain": "music_career",
                "intent": "release_planning",
            },
            "generation_plan": {"plan_hash": "hash", "request": {"prompt": "private"}},
            "intelligence": {
                "topic": "private topic",
                "augmented_idea": "private elaboration",
                "platform": "youtube",
            },
            "platform": "youtube",
            "duration": 12,
            "bpm": 98,
            "key": "A minor",
            "format": "mp3",
            "seed": 41,
            "scenes": [{"text": "generated scene"}],
        }
        safe = sanitize_generation_job_record(record)
        self.assertEqual(safe["generation_metadata"], record["generation_metadata"])
        self.assertNotIn("request", safe["generation_plan"])
        self.assertNotIn("intelligence", safe)
        self.assertEqual(safe["scenes"][0]["text"], "generated scene")
        self.assertEqual(
            {key: safe[key] for key in ("platform", "duration", "bpm", "key", "format", "seed")},
            {
                "platform": "youtube",
                "duration": 12,
                "bpm": 98,
                "key": "A minor",
                "format": "mp3",
                "seed": 41,
            },
        )

    def test_custom_requests_are_supported_without_assuming_a_domain(self):
        custom = classify_generation_request(
            "/api/custom/generate", "text", {"prompt": "something outside known categories"},
        )
        self.assertEqual(custom.domain, "general")
        self.assertEqual(custom.intent, "custom_request")
        self.assertIsNone(custom.request_id)

    def test_multimodal_route_accepts_its_requested_output_modality(self):
        metadata = classify_generation_request(
            "/api/multimodal/generate",
            "video",
            {"platforms": ["instagram"]},
            str(uuid4()),
        )
        validated = validate_metadata_header(
            json.dumps(metadata.to_dict()),
            "/api/multimodal/generate",
        )
        self.assertEqual(validated.modality, "video")
        self.assertEqual(validated.domain, "social_media")


if __name__ == "__main__":
    unittest.main()
