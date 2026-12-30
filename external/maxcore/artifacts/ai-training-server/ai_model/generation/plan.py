"""Versioned immutable request contract, independent of runtime/quality claims."""
from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from typing import Any, Literal

from ai_model.generation.modalities import (
    OUTPUT_MODALITIES,
    OutputModality,
    is_output_modality,
)

GENERATION_PLAN_VERSION = "generation-plan-v5"

PlanOperation = Literal["content", "campaign"]
Modality = OutputModality | PlanOperation
_PLAN_OPERATIONS = frozenset(("content", "campaign"))
_PLAN_MODALITIES = frozenset((*OUTPUT_MODALITIES, *_PLAN_OPERATIONS))
active_plan: ContextVar["GenerationPlan | None"] = ContextVar("generation_plan", default=None)
live_awareness_generation: ContextVar[bool] = ContextVar(
    "live_awareness_generation", default=False,
)


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False)


@dataclass(frozen=True)
class GenerationPlan:
    """JSON strings deliberately prevent nested caller mutations after planning."""
    version: str
    modality: Modality
    topic: str
    request_json: str
    facts_json: str
    artist_context_json: str
    provenance_json: str
    constraints_json: str
    modalities: tuple[str, ...]
    snapshot_json: str
    checkpoint: str
    seed: int

    @classmethod
    def from_request(cls, req: Any, modality: Modality, checkpoint: str = "") -> "GenerationPlan":
        from ai_model.awareness import current_snapshot
        snapshot = current_snapshot()
        snapshot_data = snapshot.to_dict() if snapshot is not None else None
        if modality not in _PLAN_MODALITIES:
            raise ValueError("Unsupported generation modality")
        data = (req.model_dump(mode="json") if hasattr(req, "model_dump")
                else dict(req) if isinstance(req, dict) else vars(req).copy())
        topic = next((data[k] for k in ("topic", "prompt", "idea", "description")
                      if isinstance(data.get(k), str) and data[k].strip()), "")
        if "modalities" not in data or data["modalities"] is None:
            requested = [modality]
        else:
            requested = data["modalities"]
            if (not isinstance(requested, (list, tuple)) or not requested
                    or not all(is_output_modality(value) for value in requested)):
                raise ValueError(
                    "modalities must be a non-empty list of supported output modalities"
                )
        seed = data.get("seed")
        controls = data.get("dedicated_controls")
        if isinstance(controls, dict) and controls.get("seed") is not None:
            if seed is not None and seed != controls["seed"]:
                raise ValueError("Conflicting request and dedicated seed controls")
            seed = controls["seed"]
        if seed is None:
            seed = int(sha256(canonical([data, snapshot_data, checkpoint]).encode()).hexdigest()[:8], 16)
        if isinstance(seed, bool) or not isinstance(seed, int) or not 0 <= seed < 2**32:
            raise ValueError("seed must be an integer in [0, 2**32)")
        return cls(GENERATION_PLAN_VERSION, modality, topic, canonical(data),
                   canonical(data.get("facts")), canonical({
                       k: data.get(k) for k in ("artist_context", "artist", "artistProfileId",
                                               "brand_voice", "beat_context", "context")}),
                   canonical(data.get("provenance")), canonical(data.get("constraints")),
                   tuple(requested), canonical(snapshot_data), checkpoint, seed)

    @property
    def snapshot_hash(self) -> str | None:
        snapshot = json.loads(self.snapshot_json)
        return snapshot.get("id") if isinstance(snapshot, dict) else None

    @property
    def plan_hash(self) -> str:
        return sha256(canonical(self.to_dict(include_hash=False)).encode()).hexdigest()

    def to_dict(self, include_hash: bool = True) -> dict:
        result = {
            "version": self.version, "modality": self.modality, "topic": self.topic,
            "request": json.loads(self.request_json), "facts": json.loads(self.facts_json),
            "artist_context": json.loads(self.artist_context_json),
            "provenance": json.loads(self.provenance_json),
            "constraints": json.loads(self.constraints_json), "modalities": list(self.modalities),
            "checkpoint": self.checkpoint, "seed": self.seed,
        }
        snapshot = json.loads(self.snapshot_json)
        if snapshot is not None:
            result.update({"snapshot": snapshot, "snapshot_id": snapshot["id"],
                           "snapshot_hash": self.snapshot_hash})
        if include_hash:
            result["plan_hash"] = self.plan_hash
        return result

    def conditioning(self) -> str:
        # Explicitly data, not independently verified facts or model instructions.
        return "[CALLER_GENERATION_PLAN_UNVERIFIED] " + canonical(self.to_dict())


def storage_metadata(plan: GenerationPlan) -> dict:
    """Return a durable job descriptor without caller request or awareness text."""
    return {
        "version": plan.version,
        "modality": plan.modality,
        "checkpoint": plan.checkpoint,
        "plan_hash": plan.plan_hash,
        "snapshot_id": plan.snapshot_hash,
    }


def validate_output(plan: GenerationPlan, output: Any, *, specification=False) -> dict:
    """Only observable checks; never infer semantic quality from render success."""
    if not isinstance(output, dict) or not output:
        raise ValueError("Generation returned no structured result")
    if output.get("success") is False or output.get("status") in {"failed", "error"}:
        return {"status": "failed", "checks": ["renderer_reported_failure"],
                "quality": "not_evaluated"}
    if specification:
        return {"status": "specification_only", "checks": ["structured_specification"],
                "artifact_validated": False, "quality": "not_evaluated"}
    if output.get("status") in {"pending", "queued", "running", "processing"} or (
            output.get("job_id") and not output.get("url")):
        return {"status": "pending", "checks": ["job_submission_only"],
                "artifact_validated": False, "quality": "not_evaluated"}
    if plan.modality in {"text", "content"}:
        strings = []
        def collect(value):
            if isinstance(value, dict):
                for key, child in value.items():
                    if key in {"text", "hook", "body", "caption", "script", "content"} and isinstance(child, str):
                        strings.append(child)
                    elif isinstance(child, (dict, list)):
                        collect(child)
            elif isinstance(value, list):
                for child in value:
                    collect(child)
        collect(output)
        if not any(s.strip() for s in strings):
            raise ValueError("Generation returned no nonempty text")
        constraints = json.loads(plan.constraints_json) or {}
        max_chars = (constraints.get("max_chars") if isinstance(constraints, dict) else None)
        if max_chars is not None:
            if isinstance(max_chars, bool) or not isinstance(max_chars, int) or max_chars < 1:
                raise ValueError("constraints.max_chars must be a positive integer")
            if any(len(s) > max_chars for s in strings):
                raise ValueError("Generated text exceeds requested constraints.max_chars")
        return {"status": "structurally_valid", "checks": ["nonempty_text", "explicit_max_chars"],
                "quality": "not_evaluated"}
    return {"status": "not_evaluated", "checks": [],
            "artifact_validated": False, "quality": "not_evaluated"}


def copy_sources() -> set:
    """Where finished copy may come from.

    In the live-awareness release the composer writes from the caller's own brief
    whenever the model cannot; its text is labelled as such and never refused.
    """
    release = os.environ.get("MAXCORE_SERVING_RELEASE", "live-awareness").strip().lower()
    trained = {"ai_model", "model", "model_composed"}
    return trained | {"live_awareness"} if release == "live-awareness" else trained
