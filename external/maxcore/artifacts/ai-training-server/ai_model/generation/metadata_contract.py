"""Shared domain metadata and privacy policy for account requests and MaxCore jobs."""
from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
import json
from pathlib import Path
import re
import uuid
from typing import Any

_CONTRACT_PATH = Path(__file__).with_name("metadata_contract.json")
with _CONTRACT_PATH.open(encoding="utf-8") as _contract_file:
    METADATA_CONTRACT = json.load(_contract_file)

SCHEMA_VERSION = METADATA_CONTRACT["schema_version"]
DOMAINS = frozenset(METADATA_CONTRACT["domains"])
MODALITIES = frozenset(METADATA_CONTRACT["modalities"])
MODALITY_ALIASES = METADATA_CONTRACT["modality_aliases"]
INTENTS = METADATA_CONTRACT["intents"]
_PRIVATE_JOB_FIELDS = frozenset(METADATA_CONTRACT["maxcore_job_metadata"]["never_persist_request_fields"])
_PRIVATE_JOB_SECTIONS = frozenset(METADATA_CONTRACT["maxcore_job_metadata"]["never_persist_job_sections"])
active_generation_metadata: ContextVar["GenerationMetadata | None"] = ContextVar(
    "maxcore_generation_metadata", default=None,
)
active_generation_path: ContextVar[str | None] = ContextVar(
    "maxcore_generation_path", default=None,
)

if set(INTENTS) != set(DOMAINS) or any(
    not isinstance(values, list) or not values for values in INTENTS.values()
):
    raise RuntimeError("Generation metadata contract has invalid domain intent catalogs")
if any(value not in MODALITIES for value in METADATA_CONTRACT["route_modalities"].values()):
    raise RuntimeError("Generation metadata contract maps an unsupported output modality")
ROUTE_DOMAINS = METADATA_CONTRACT["route_domains"]
ROUTE_INTENTS = METADATA_CONTRACT["route_intents"]
ROUTE_AWARENESS_MODES = METADATA_CONTRACT["route_awareness_modes"]
_GENERATION_ROUTES = set(METADATA_CONTRACT["route_modalities"])
_DYNAMIC_MODALITY_ROUTES = set(METADATA_CONTRACT["dynamic_modality_routes"])
if not _DYNAMIC_MODALITY_ROUTES.issubset(_GENERATION_ROUTES):
    raise RuntimeError("Generation metadata contract marks an undeclared dynamic-modality route")
if any(
    set(routes) != _GENERATION_ROUTES
    for routes in (ROUTE_DOMAINS, ROUTE_INTENTS, ROUTE_AWARENESS_MODES)
):
    raise RuntimeError("Generation metadata contract must classify every declared route")
if any(domain not in DOMAINS for domain in ROUTE_DOMAINS.values()):
    raise RuntimeError("Generation metadata contract maps an unsupported domain")
if any(
    route not in METADATA_CONTRACT["route_modalities"]
    for route in (*ROUTE_DOMAINS, *ROUTE_INTENTS, *ROUTE_AWARENESS_MODES)
):
    raise RuntimeError("Generation metadata contract refers to an undeclared generation route")
if any(route not in ROUTE_DOMAINS for route in ROUTE_INTENTS):
    raise RuntimeError("Generation metadata contract gives an intent no default domain")
if any(
    intent not in INTENTS[ROUTE_DOMAINS[route]]
    for route, intent in ROUTE_INTENTS.items()
):
    raise RuntimeError("Generation metadata contract maps an intent outside its route domain")
if any(
    mode not in {"content", "social", "advertising", "image", "audio", "video", "music"}
    for mode in ROUTE_AWARENESS_MODES.values()
):
    raise RuntimeError("Generation metadata contract maps an unsupported awareness mode")


@dataclass(frozen=True)
class GenerationMetadata:
    schema_version: int
    request_id: str | None
    domain: str
    intent: str
    modality: str
    endpoint: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "request_id": self.request_id,
            "domain": self.domain,
            "intent": self.intent,
            "modality": self.modality,
            "endpoint": self.endpoint,
        }


def canonical_modality(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = MODALITY_ALIASES.get(value, value)
    return normalized if normalized in MODALITIES else None


def _request_data(request: Any) -> dict:
    if isinstance(request, dict):
        return request
    if hasattr(request, "model_dump"):
        data = request.model_dump(mode="json")
        return data if isinstance(data, dict) else {}
    return {}


def _normal_label(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", value.strip().lower().replace("_", " ").replace("-", " "))


def _resolve_domain(request: dict, endpoint: str) -> str:
    aliases = METADATA_CONTRACT["domain_aliases"]
    for field in ("generation_domain", "domain", "industry_domain", "industry"):
        value = _normal_label(request.get(field))
        if not value:
            continue
        candidate = aliases.get(value, value.replace(" ", "_"))
        if candidate in DOMAINS:
            return candidate

    platform_values = request.get("platforms")
    if not isinstance(platform_values, list):
        platform_values = [request.get("platform")]
    social_platforms = {value.casefold() for value in METADATA_CONTRACT["social_platforms"]}
    has_social_context = any(
        isinstance(value, str) and value.strip().casefold() in social_platforms
        for value in platform_values
    )
    has_music_context = any(
        field in request and request[field] not in (None, "", [], {})
        for field in METADATA_CONTRACT["music_signal_fields"]
    )
    route_domain = METADATA_CONTRACT["route_domains"].get(endpoint, "general")
    if has_social_context and has_music_context:
        return "cross_domain"
    if route_domain == "music_industry":
        return "music_industry"
    if route_domain == "social_media" and has_music_context:
        return "cross_domain"
    if has_social_context:
        return "social_media"
    if has_music_context:
        return "music_career"
    return route_domain


def classify_generation_request(
    endpoint: str,
    modality: object,
    request: Any,
    request_id: str | None = None,
) -> GenerationMetadata:
    normalized_modality = canonical_modality(modality)
    if normalized_modality is None:
        raise ValueError("Generation metadata requires a supported output modality")
    path = endpoint.split("?", 1)[0]
    data = _request_data(request)
    domain = _resolve_domain(data, path)
    requested_intent = data.get("intent_category", data.get("request_intent"))
    known_intents = {intent for items in INTENTS.values() for intent in items}
    if isinstance(requested_intent, str) and requested_intent in known_intents:
        intent = requested_intent if requested_intent in INTENTS[domain] else "custom_request"
    else:
        intent = METADATA_CONTRACT["route_intents"].get(path, METADATA_CONTRACT["default_intent"])
        if intent not in INTENTS[domain]:
            intent = METADATA_CONTRACT["default_intent"]
    if request_id is not None:
        try:
            uuid.UUID(request_id)
        except (ValueError, AttributeError, TypeError) as exc:
            raise ValueError("Generation metadata request ID is invalid") from exc
    return GenerationMetadata(SCHEMA_VERSION, request_id, domain, intent, normalized_modality, path)


def validate_metadata_header(raw: str, endpoint: str) -> GenerationMetadata:
    limits = METADATA_CONTRACT["maxcore_job_metadata"]
    if not isinstance(raw, str) or len(raw.encode("utf-8")) > limits["max_header_bytes"]:
        raise ValueError("Generation metadata header exceeds its size limit")
    try:
        payload = json.loads(raw)
    except (json.JSONDecodeError, TypeError) as exc:
        raise ValueError("Generation metadata header is invalid JSON") from exc
    if not isinstance(payload, dict) or set(payload) != set(limits["fields"]):
        raise ValueError("Generation metadata header has an unsupported shape")
    if type(payload["schema_version"]) is not int or payload["schema_version"] != SCHEMA_VERSION:
        raise ValueError("Generation metadata schema version is unsupported")
    normalized_modality = canonical_modality(payload["modality"])
    path = endpoint.split("?", 1)[0]
    declared_modality = (
        None if path in _DYNAMIC_MODALITY_ROUTES
        else METADATA_CONTRACT["route_modalities"].get(path)
    )
    if (
        normalized_modality is None
        or not isinstance(payload["endpoint"], str)
        or payload["endpoint"] != path
        or (
            declared_modality is not None
            and normalized_modality != canonical_modality(declared_modality)
        )
    ):
        raise ValueError("Generation metadata route or modality does not match this request")
    if not isinstance(payload["domain"], str) or payload["domain"] not in DOMAINS:
        raise ValueError("Generation metadata domain is unsupported")
    if (
        not isinstance(payload["intent"], str)
        or payload["intent"] not in INTENTS[payload["domain"]]
    ):
        raise ValueError("Generation metadata intent is unsupported for its domain")
    request_id = payload["request_id"]
    if not isinstance(request_id, str):
        raise ValueError("Generation metadata request ID is required")
    try:
        uuid.UUID(request_id)
    except (ValueError, AttributeError, TypeError) as exc:
        raise ValueError("Generation metadata request ID is invalid") from exc
    return GenerationMetadata(
        SCHEMA_VERSION, request_id, payload["domain"], payload["intent"],
        normalized_modality, path,
    )


def sanitize_generation_job_record(value: Any) -> Any:
    """Remove original user-request fields before a job record reaches disk."""
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if key == "generation_metadata":
                result[key] = item
                continue
            normalized_key = re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower().replace("-", "_")
            if normalized_key in _PRIVATE_JOB_SECTIONS:
                continue
            if normalized_key in _PRIVATE_JOB_FIELDS:
                continue
            result[key] = sanitize_generation_job_record(item)
        return result
    if isinstance(value, (list, tuple)):
        return [sanitize_generation_job_record(item) for item in value]
    return value
