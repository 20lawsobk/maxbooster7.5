from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

import server
import storage_client


class RecordingCurriculum:
    def __init__(self) -> None:
        self.records: list[dict] = []

    def record_feedback(self, **record: object) -> None:
        self.records.append(record)


def _request() -> server.ApiTrainFeedbackRequest:
    return server.ApiTrainFeedbackRequest(
        user_id="admin-owner",
        feedback_id="feedback-123",
        source="autopilot_performance",
        trigger="measured_autopilot_outcome",
        engagement_rate=5.0,
        platform="instagram",
        content_type="advertising_campaign_post",
        hook_type="story",
        media_type="video",
        curriculum_hint="reinforce_high_engagement_style",
    )


def test_autopilot_feedback_enters_owner_scoped_maxcore_curriculum(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()

    response = asyncio.run(server.train_feedback_endpoint(_request(), _key=None))

    assert response == {
        "ok": True,
        "curriculum": "recorded",
        "user_id": "admin-owner",
        "feedback_id": "feedback-123",
    }
    assert curriculum.records == [
        {
            "user_id": "admin-owner",
            "platform": "instagram",
            "engagement_rate": 5.0,
            "content_type": "advertising_campaign_post",
            "style_tags": [
                "story",
                "video",
                "reinforce_high_engagement_style",
            ],
        }
    ]
    assert (tmp_path / "feedback_log.json").is_file()


def _media_request() -> server.ApiTrainFeedbackRequest:
    return server.ApiTrainFeedbackRequest(
        user_id="admin-owner",
        feedback_id="feedback-media-1",
        source="autopilot_performance",
        trigger="measured_autopilot_outcome",
        engagement_rate=5.0,
        platform="instagram",
        content_type="advertising_campaign_post",
        hook_type="story",
        media_type="video",
        media=[
            server.ApiMediaFeedback(
                modality="image",
                engagement_rate=4.2,
                asset_id="img-1",
                style_tags=["cover", "neon", "cover"],
            ),
            server.ApiMediaFeedback(
                modality="audio",
                engagement_rate=6.5,
                asset_id="aud-1",
                style_tags=["808"],
            ),
            server.ApiMediaFeedback(
                modality="video",
                engagement_rate=8.0,
                script_id="vid-script-1",
                style_tags=["hook"],
            ),
        ],
    )


def test_media_feedback_enters_one_curriculum_path_per_modality(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()

    response = asyncio.run(
        server.train_feedback_endpoint(_media_request(), _key=None)
    )

    assert response["curriculum"] == "recorded"
    assert response["media"] == [
        {"modality": "image", "recorded": True, "asset_id": "img-1"},
        {"modality": "audio", "recorded": True, "asset_id": "aud-1"},
        {"modality": "video", "recorded": True, "asset_id": None},
    ]
    assert [row["content_type"] for row in curriculum.records] == [
        "advertising_campaign_post",
        "image",
        "audio",
        "video",
    ]
    assert curriculum.records[1]["style_tags"] == [
        "image", "cover", "neon",
    ]
    assert curriculum.records[1]["engagement_rate"] == 4.2
    assert curriculum.records[2]["style_tags"] == ["audio", "808"]
    assert curriculum.records[3]["style_tags"] == ["video", "hook"]
    stored = json.loads((tmp_path / "feedback_log.json").read_text())
    assert stored[-1]["media"][0]["modality"] == "image"
    assert stored[-1]["modality"] == "text"


def test_media_only_feedback_records_three_paths_without_a_text_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()
    request = _media_request().model_copy(update={"primary": False})

    response = asyncio.run(
        server.train_feedback_endpoint(request, _key=None)
    )

    assert response["curriculum"] == "recorded"
    assert [row["content_type"] for row in curriculum.records] == [
        "image",
        "audio",
        "video",
    ]
    assert all(row["recorded"] for row in response["media"])


def test_media_only_feedback_requires_a_media_entry() -> None:
    with pytest.raises(ValueError, match="media must contain an entry"):
        server.ApiTrainFeedbackRequest(
            user_id="admin-owner",
            source="autopilot_performance",
            trigger="measured_autopilot_outcome",
            engagement_rate=5.0,
            platform="instagram",
            content_type="post",
            hook_type="story",
            media_type="image",
            primary=False,
            media=[],
        )


def test_ownerless_media_feedback_is_audited_but_not_trained(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def must_not_be_called() -> RecordingCurriculum:
        raise AssertionError("ownerless media must not enter an account curriculum")

    monkeypatch.setattr(
        storage_client, "get_curriculum_client", must_not_be_called
    )
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()
    request = _media_request().model_copy(update={"user_id": None})

    response = asyncio.run(
        server.train_feedback_endpoint(request, _key=None)
    )

    assert response["curriculum"] == "not_recorded_ownerless"
    assert [row["recorded"] for row in response["media"]] == [False, False, False]
    assert (tmp_path / "feedback_log.json").is_file()


def test_autopilot_feedback_fails_closed_when_curriculum_storage_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unavailable() -> RecordingCurriculum:
        raise RuntimeError("storage unavailable")

    monkeypatch.setattr(storage_client, "get_curriculum_client", unavailable)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()

    with pytest.raises(server.HTTPException) as exc:
        asyncio.run(server.train_feedback_endpoint(_request(), _key=None))

    assert exc.value.status_code == 503
    assert not (tmp_path / "feedback_log.json").exists()
    assert server._feedback_records == []


def test_ownerless_legacy_feedback_is_audited_without_entering_user_curriculum(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def must_not_be_called() -> RecordingCurriculum:
        raise AssertionError("ownerless signal must not enter an account curriculum")

    monkeypatch.setattr(storage_client, "get_curriculum_client", must_not_be_called)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()
    request = _request().model_copy(update={"user_id": None})

    response = asyncio.run(server.train_feedback_endpoint(request, _key=None))

    assert response["ok"] is True
    assert response["curriculum"] == "not_recorded_ownerless"
    assert response["user_id"] is None
    assert (tmp_path / "feedback_log.json").is_file()


def _post_feedback_http(payload: dict) -> tuple[int, dict]:
    """Send one media payload through FastAPI parsing and the real endpoint."""
    from fastapi import FastAPI

    app = FastAPI()
    app.post("/api/train/feedback")(server.train_feedback_endpoint)
    app.dependency_overrides[server.verify_api_key] = lambda: {"scopes": ["train"]}
    body = json.dumps(payload).encode()
    messages: list[dict] = []
    delivered = False

    async def receive() -> dict:
        nonlocal delivered
        if delivered:
            return {"type": "http.disconnect"}
        delivered = True
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message: dict) -> None:
        messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/train/feedback",
        "raw_path": b"/api/train/feedback",
        "root_path": "",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 80),
    }
    asyncio.run(app(scope, receive, send))
    status = next(
        message["status"]
        for message in messages
        if message["type"] == "http.response.start"
    )
    raw = b"".join(
        message.get("body", b"")
        for message in messages
        if message["type"] == "http.response.body"
    )
    return status, json.loads(raw)


def test_media_feedback_http_route_records_and_rejects_bad_payloads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()

    valid = {
        "user_id": "admin-owner",
        "feedback_id": "http-media-1",
        "source": "media_performance",
        "trigger": "measured_media_outcome",
        "engagement_rate": 6.5,
        "platform": "instagram",
        "content_type": "image_asset",
        "hook_type": "unknown",
        "media_type": "image",
        "modality": "image",
        "primary": False,
        "media": [
            {"modality": "image", "engagement_rate": 4.2, "asset_id": "img-1"},
            {"modality": "video", "engagement_rate": 8.0, "script_id": "vid-1"},
        ],
    }
    status, response = _post_feedback_http(valid)

    assert status == 200
    assert response["curriculum"] == "recorded"
    assert response["media"] == [
        {"modality": "image", "recorded": True, "asset_id": "img-1"},
        {"modality": "video", "recorded": True, "asset_id": None},
    ]
    assert [row["content_type"] for row in curriculum.records] == [
        "image",
        "video",
    ]

    bad_rate = {
        **valid,
        "media": [{"modality": "image", "engagement_rate": -1}],
    }
    status, _ = _post_feedback_http(bad_rate)
    assert status == 422
    assert len(curriculum.records) == 2

    missing_media = {**valid, "media": []}
    status, _ = _post_feedback_http(missing_media)
    assert status == 422
    assert len(curriculum.records) == 2


def _media_entry(**overrides: object) -> server.ApiMediaFeedback:
    values: dict = {"modality": "image", "engagement_rate": 4.2}
    values.update(overrides)
    return server.ApiMediaFeedback(**values)


@pytest.mark.parametrize(
    "engagement_rate", [-0.01, 10_000.01, float("nan"), float("inf")]
)
def test_media_feedback_rejects_unmeasured_rates(engagement_rate: float) -> None:
    with pytest.raises(ValidationError):
        server.ApiMediaFeedback(modality="image", engagement_rate=engagement_rate)


def test_media_feedback_rejects_an_unknown_modality() -> None:
    with pytest.raises(ValidationError):
        server.ApiMediaFeedback(modality="text", engagement_rate=4.0)


def test_media_feedback_requires_a_measured_rate() -> None:
    with pytest.raises(ValidationError):
        server.ApiMediaFeedback(modality="audio")


def test_media_feedback_is_limited_to_three_entries_and_twelve_tags() -> None:
    with pytest.raises(ValidationError):
        server.ApiTrainFeedbackRequest(
            user_id="admin-owner",
            source="autopilot_performance",
            trigger="measured_autopilot_outcome",
            engagement_rate=5.0,
            platform="instagram",
            content_type="post",
            hook_type="story",
            media_type="video",
            media=[_media_entry() for _ in range(4)],
        )
    with pytest.raises(ValidationError):
        _media_entry(style_tags=[f"tag-{index}" for index in range(13)])


def test_media_feedback_normalizes_tags_and_keeps_asset_ids_out_of_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()
    request = _request().model_copy(
        update={
            "primary": False,
            "media": [
                server.ApiMediaFeedback(
                    modality="image",
                    engagement_rate=4.2,
                    asset_id="img-1",
                    style_tags=[
                        "  neon   glow  ",
                        "neon glow",
                        "image",
                        "x" * 100,
                    ],
                )
            ],
        }
    )

    response = asyncio.run(
        server.train_feedback_endpoint(request, _key=None)
    )

    assert response["curriculum"] == "recorded"
    assert curriculum.records[0]["style_tags"] == [
        "image",
        "neon glow",
        "x" * 64,
    ]
    assert "img-1" not in curriculum.records[0]["style_tags"]
    stored = json.loads((tmp_path / "feedback_log.json").read_text())[-1]
    assert stored["primary"] is False
    assert stored["media"][0]["asset_id"] == "img-1"


def test_media_feedback_caps_style_tags_at_twelve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curriculum = RecordingCurriculum()
    monkeypatch.setattr(storage_client, "get_curriculum_client", lambda: curriculum)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()
    request = _request().model_copy(
        update={
            "primary": False,
            "media": [
                server.ApiMediaFeedback(
                    modality="video",
                    engagement_rate=8.0,
                    style_tags=[f"tag-{index}" for index in range(12)],
                )
            ],
        }
    )

    asyncio.run(server.train_feedback_endpoint(request, _key=None))

    assert curriculum.records[0]["style_tags"] == ["video"] + [
        f"tag-{index}" for index in range(11)
    ]


def test_media_feedback_fails_closed_when_curriculum_storage_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unavailable() -> RecordingCurriculum:
        raise RuntimeError("storage unavailable")

    monkeypatch.setattr(storage_client, "get_curriculum_client", unavailable)
    monkeypatch.setattr(
        server, "_FEEDBACK_LOG_PATH", tmp_path / "feedback_log.json"
    )
    with server._feedback_lock:
        server._feedback_records.clear()

    with pytest.raises(server.HTTPException) as exc:
        asyncio.run(server.train_feedback_endpoint(_media_request(), _key=None))

    assert exc.value.status_code == 503
    assert not (tmp_path / "feedback_log.json").exists()
    assert server._feedback_records == []


def test_curriculum_feedback_is_isolated_between_accounts() -> None:
    class MemoryStorage:
        def __init__(self) -> None:
            self.values: dict[str, object] = {}

        def lpush(self, key: str, value: object) -> int:
            self.values.setdefault(key, [])
            assert isinstance(self.values[key], list)
            self.values[key].insert(0, value)
            return len(self.values[key])

        def ltrim(self, key: str, start: int, stop: int) -> None:
            assert isinstance(self.values[key], list)
            self.values[key] = self.values[key][start : stop + 1]

        def hset(self, key: str, field: str, value: object) -> None:
            self.values.setdefault(key, {})
            assert isinstance(self.values[key], dict)
            self.values[key][field] = value

        def incr(self, key: str) -> int:
            self.values[key] = int(self.values.get(key, 0)) + 1
            return int(self.values[key])

        def lrange(self, key: str, start: int, stop: int) -> list[dict]:
            values = self.values.get(key, [])
            assert isinstance(values, list)
            return values[start : stop + 1]

        def lrange_strict(self, key: str, start: int, stop: int) -> list[dict]:
            return self.lrange(key, start, stop)

        def hgetall(self, key: str) -> dict:
            value = self.values.get(key, {})
            assert isinstance(value, dict)
            return value

    curriculum = storage_client.CurriculumStateClient(MemoryStorage())
    curriculum.record_feedback(
        user_id="admin-owner",
        platform="instagram",
        engagement_rate=5.0,
        content_type="video",
        style_tags=["story"],
    )
    curriculum.record_feedback(
        user_id="regular-owner",
        platform="instagram",
        engagement_rate=7.0,
        content_type="text",
        style_tags=["question"],
    )

    admin_feedback = curriculum.get_top_performers("admin-owner")
    assert len(admin_feedback) == 1
    assert admin_feedback[0]["user_id"] == "admin-owner"
    assert admin_feedback[0]["style_tags"] == ["story"]
    assert admin_feedback[0]["content_type"] == "video"
    assert [
        item["style_tags"]
        for item in curriculum.get_top_performers("regular-owner")
    ] == [["question"]]
