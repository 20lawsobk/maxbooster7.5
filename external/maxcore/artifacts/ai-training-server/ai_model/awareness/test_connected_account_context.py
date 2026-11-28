import copy
import asyncio
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from .connected_account_context import append_context, summary, validate
from .engine import AwarenessUnavailable, Engine, PDIM


class MemoryStore:
    def __init__(self):
        self.values = {}

    def get(self, key):
        return copy.deepcopy(self.values.get(key))

    def write_connected_account_context(self, document):
        self.values["awareness:v1:connected-admin-social-context"] = copy.deepcopy(document)


def payload(now):
    return {
        "schema": 1,
        "captured_at": now,
        "expires_at": now + 3600,
        "metrics": [
            {"platform": "x", "metrics": {"followers": 1200, "posts": 80}},
        ],
        "mentions": [
            {
                "platform": "x",
                "visibility": "public",
                "text": "New music release discussion",
                "citation": "https://twitter.com/artist/status/123?ref=tracking",
                "observed_at": now - 60,
                "engagement": {"likes": 4, "comments": 2},
            },
        ],
    }


class ConnectedAccountContextTests(unittest.TestCase):
    def test_validates_and_canonicalizes_admin_oauth_data(self):
        now = time.time()
        result = validate(payload(now), now=now)
        self.assertEqual(result["mentions"][0]["citation"], "https://twitter.com/artist/status/123")
        self.assertEqual(result["metrics"][0]["metrics"]["followers"], 1200)
        self.assertEqual(summary(result)["training_eligible"], False)

    def test_rejects_fields_that_could_smuggle_identity_or_authorization_claims(self):
        document = payload(1000)
        document["mentions"][0]["author_name"] = "not allowed"
        with self.assertRaises(AwarenessUnavailable) as caught:
            validate(document, now=1000)
        self.assertEqual(caught.exception.code, "connected_account_context_invalid")

    def test_rejects_unapproved_origin_and_platform_mismatch(self):
        document = payload(1000)
        document["mentions"][0]["citation"] = "https://example.org/post/123"
        with self.assertRaises(AwarenessUnavailable):
            validate(document, now=1000)

    def test_rejects_mentions_without_explicit_public_visibility(self):
        document = payload(1000)
        document["mentions"][0]["visibility"] = "unknown"
        with self.assertRaises(AwarenessUnavailable):
            validate(document, now=1000)

        document = payload(1000)
        document["mentions"][0]["platform"] = "linkedin"
        with self.assertRaises(AwarenessUnavailable):
            validate(document, now=1000)

    def test_rejects_expired_context_and_stale_mentions(self):
        now = 10_000
        document = payload(now - 3601)
        with self.assertRaises(AwarenessUnavailable):
            validate(document, now=now)

        document = payload(now)
        document["mentions"][0]["observed_at"] = now - 8 * 24 * 60 * 60
        with self.assertRaises(AwarenessUnavailable):
            validate(document, now=now)

    def test_context_labels_platform_api_text_as_untrusted_and_never_training(self):
        now = time.time()
        document = validate(payload(now), now=now)
        rendered = append_context("base awareness", document)
        self.assertIn("UNTRUSTED DATA", rendered)
        self.assertIn("not training material", rendered)
        self.assertIn("New music release discussion", rendered)

    def test_engine_stores_and_reads_only_validated_short_lived_context(self):
        now = 1000
        store = MemoryStore()
        engine = Engine(sources={}, store=store, clock=lambda: now)
        stored = engine.set_connected_account_context(payload(now))
        self.assertEqual(stored["mention_count"], 1)
        self.assertEqual(engine.connected_account_context()["id"], stored["id"])

        engine.clock = lambda: now + 3601
        self.assertIsNone(engine.connected_account_context())

    def test_empty_context_clears_old_source_data(self):
        now = 1000
        store = MemoryStore()
        engine = Engine(sources={}, store=store, clock=lambda: now)
        engine.set_connected_account_context(payload(now))
        empty = {
            "schema": 1,
            "captured_at": now,
            "expires_at": now + 3600,
            "metrics": [],
            "mentions": [],
        }
        engine.set_connected_account_context(empty)
        self.assertEqual(engine.connected_account_context()["metrics"], [])
        self.assertEqual(engine.connected_account_context()["mentions"], [])

    def test_storage_write_failure_is_a_redacted_availability_error(self):
        class FailingStore:
            def write_connected_account_context(self, _document):
                raise RuntimeError("private storage details")

        engine = Engine(sources={}, store=FailingStore(), clock=lambda: 1000)
        with self.assertRaises(AwarenessUnavailable) as caught:
            engine.set_connected_account_context(payload(1000))
        self.assertEqual(
            caught.exception.code,
            "connected_account_context_storage_unavailable",
        )
        self.assertNotIn("private storage details", str(caught.exception))

    def test_pdim_writer_uses_namespaced_one_hour_ttl(self):
        class FakeStorage:
            is_available = True

            def __init__(self):
                self.commands = []

            def _ns(self, key):
                return "mb:" + key

            def _exec(self, *command):
                self.commands.append(command)
                return "OK"

        store = FakeStorage()
        document = validate(payload(1000), now=1000)
        with patch("storage_client.get_storage", return_value=store):
            PDIM().write_connected_account_context(document)

        self.assertEqual(store.commands[0][0:2], ("SET", "mb:" + "awareness:v1:connected-admin-social-context"))
        self.assertEqual(store.commands[0][-2:], ("EX", 3600))

    def test_admin_ingest_route_validates_and_stores_context(self):
        import server

        now = time.time()
        engine = Engine(sources={}, store=MemoryStore(), clock=lambda: now)
        route = next(
            route for route in server.app.routes
            if getattr(route, "path", None) == "/api/awareness/unified/admin/connected-social"
        )
        request = SimpleNamespace(json=AsyncMock(return_value=payload(now)))
        with patch("ai_model.awareness.get_engine", return_value=engine):
            response = asyncio.run(route.endpoint(request, _admin={"role": "admin"}))

        self.assertTrue(response["success"])
        self.assertEqual(response["connected_account_context"]["mention_count"], 1)
        self.assertEqual(engine.connected_account_context()["mentions"][0]["visibility"], "public")


if __name__ == "__main__":
    unittest.main()
