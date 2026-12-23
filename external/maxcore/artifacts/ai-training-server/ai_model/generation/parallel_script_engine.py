"""Parallel multi-modal script engine for the MaxCore trainer.

The engine turns one creative brief into four linked scripts:

* text  - hook, body, and CTA from the serving model.
* image - visual prompt, headline, layout, palette, and aspect ratio.
* audio - concept, tempo, key, arrangement, instrumentation, and mix notes.
* video - scene-by-scene storyboard with timing and renderer input.

Text is the narrative spine because the model call is the expensive stage.
Image, audio, and video then run at the same time. Each media script carries a
``renderer_request`` that the existing image, audio, and video endpoints accept,
so this engine plans and conditions work without duplicating the renderers.

The engine is safe for the trainer:

* it never copies source-authored awareness text into training records;
* it records the awareness snapshot id, not the awareness payload;
* each modality has a deadline, bounded retries, and a circuit breaker;
* failed media never blocks the other media;
* a failed text model leaves a deterministic spine and a partial bundle.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import uuid
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor, as_completed, wait
from contextvars import copy_context
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from ai_model.generation.modalities import (
    MEDIA_OUTPUT_MODALITIES,
    OUTPUT_MODALITIES,
    OutputModality,
)
from ai_model.generation.script_optimizer import MAX_CANDIDATES, critique_content

MODALITIES = OUTPUT_MODALITIES
ENGINE_VERSION = "parallel-script-engine-v1"
SCHEMA_VERSION = "maxcore-parallel-script-v1"
MAX_WORKERS = 8
MAX_BATCH_PARALLEL = 4


class ScriptEngineError(ValueError):
    """A request cannot be run as written."""


def _clean(value: Any, limit: int = 2000) -> str:
    if not isinstance(value, str):
        return ""
    text = " ".join(value.split()).strip()
    return text[:limit]


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


@dataclass
class ScriptBundleRequest:
    """One brief. ``awareness`` is already merged and caller-scoped."""

    idea: str
    platform: str = "instagram"
    goal: str = "engagement"
    tone: str = "authentic"
    genre: str = ""
    target_audience: str = ""
    bpm: Optional[float] = None
    key: str = ""
    awareness: str = ""
    modalities: tuple[OutputModality, ...] = MODALITIES
    duration_seconds: float = 15.0
    aspect_ratio: str = ""
    max_workers: int = 4
    timeout_seconds: float = 25.0
    retries: int = 1
    seed: int = 0
    candidates: int = 1
    metadata: dict[str, Any] = field(default_factory=dict)

    def normalised(self) -> "ScriptBundleRequest":
        idea = _clean(self.idea, 500)
        if not idea:
            raise ScriptEngineError("idea is required")
        raw_modalities = self.modalities
        if isinstance(raw_modalities, str):
            raw_modalities = raw_modalities.split(",")
        requested = tuple(dict.fromkeys(
            str(m).strip().lower() for m in raw_modalities if str(m).strip()
        ))
        if not requested or any(m not in MODALITIES for m in requested):
            raise ScriptEngineError(
                f"modalities must be a non-empty subset of {', '.join(MODALITIES)}"
            )
        timeout = _clamp(self.timeout_seconds, 2.0, 120.0)
        workers = int(_clamp(self.max_workers, 1, min(MAX_WORKERS, len(requested))))
        retries = int(_clamp(self.retries, 0, 3))
        bpm = self.bpm
        if bpm is not None:
            try:
                bpm = _clamp(float(bpm), 40.0, 220.0)
            except (TypeError, ValueError) as exc:
                raise ScriptEngineError("bpm must be a number in 40..220") from exc
        seed = int(self.seed)
        if not 0 <= seed < 2**32:
            raise ScriptEngineError("seed must be in [0, 2**32)")
        return replace(
            self,
            idea=idea,
            platform=_clean(self.platform, 80) or "instagram",
            goal=_clean(self.goal, 120) or "engagement",
            tone=_clean(self.tone, 80) or "authentic",
            genre=_clean(self.genre, 120),
            target_audience=_clean(self.target_audience, 200),
            bpm=bpm,
            key=_clean(self.key, 24),
            awareness=self.awareness if isinstance(self.awareness, str) else "",
            modalities=requested,
            duration_seconds=_clamp(self.duration_seconds, 5.0, 120.0),
            aspect_ratio=_clean(self.aspect_ratio, 20),
            max_workers=workers,
            timeout_seconds=timeout,
            retries=retries,
            seed=seed,
            candidates=int(_clamp(self.candidates, 1, MAX_CANDIDATES)),
            metadata=dict(self.metadata) if isinstance(self.metadata, dict) else {},
        )


@dataclass
class ModalityScript:
    modality: str
    status: str
    content: dict[str, Any] = field(default_factory=dict)
    source: str = ""
    error: str = ""
    latency_ms: float = 0.0
    attempts: int = 0
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "modality": self.modality,
            "status": self.status,
            "source": self.source,
            "content": self.content,
            "error": self.error,
            "latency_ms": round(self.latency_ms, 1),
            "attempts": self.attempts,
            "warnings": list(self.warnings),
        }


@dataclass
class ScriptBundle:
    bundle_id: str
    created_at: float
    status: str
    request: dict[str, Any]
    scripts: dict[str, ModalityScript]
    elapsed_ms: float
    stage_ms: dict[str, float]
    worker_count: int
    plan_hash: str = ""
    snapshot_id: str = ""
    cached: bool = False
    optimization: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        scripts = {name: script.to_dict() for name, script in self.scripts.items()}
        return {
            "schema": SCHEMA_VERSION,
            "engine": ENGINE_VERSION,
            "bundle_id": self.bundle_id,
            "created_at": self.created_at,
            "status": self.status,
            "request": self.request,
            "scripts": scripts,
            "text": scripts.get("text", {}).get("content"),
            "image": scripts.get("image", {}).get("content"),
            "audio": scripts.get("audio", {}).get("content"),
            "video": scripts.get("video", {}).get("content"),
            "elapsed_ms": round(self.elapsed_ms, 1),
            "stage_ms": {k: round(v, 1) for k, v in self.stage_ms.items()},
            "worker_count": self.worker_count,
            "plan_hash": self.plan_hash,
            "snapshot_id": self.snapshot_id,
            "cached": self.cached,
            "optimization": dict(self.optimization),
            "warnings": list(self.warnings),
            "summary": {
                "requested": list(self.request.get("modalities", [])),
                "completed": sorted(
                    n for n, s in self.scripts.items() if s.status == "completed"
                ),
                "failed": sorted(
                    n for n, s in self.scripts.items()
                    if s.status in {"failed", "timeout", "circuit_open"}
                ),
            },
        }

    def training_records(self) -> list[dict[str, Any]]:
        return script_bundle_training_records(self)


class _BundleCache:
    def __init__(self, ttl_seconds: float, max_entries: int) -> None:
        self._ttl = max(0.0, float(ttl_seconds))
        self._max = max(1, int(max_entries))
        self._items: OrderedDict[str, tuple[float, ScriptBundle]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: str) -> Optional[ScriptBundle]:
        if self._ttl <= 0:
            return None
        now = time.monotonic()
        with self._lock:
            item = self._items.get(key)
            if item is None:
                return None
            saved_at, bundle = item
            if now - saved_at > self._ttl:
                self._items.pop(key, None)
                return None
            self._items.move_to_end(key)
            return replace(bundle, cached=True)

    def put(self, key: str, bundle: ScriptBundle) -> None:
        if self._ttl <= 0:
            return
        with self._lock:
            self._items[key] = (time.monotonic(), bundle)
            self._items.move_to_end(key)
            while len(self._items) > self._max:
                self._items.popitem(last=False)

    def size(self) -> int:
        with self._lock:
            return len(self._items)


class _CircuitBreaker:
    """Small per-modality breaker. It stops a dead dependency for 30 s."""

    def __init__(self, threshold: int = 3, cooldown_seconds: float = 30.0) -> None:
        self._threshold = max(1, int(threshold))
        self._cooldown = max(1.0, float(cooldown_seconds))
        self._failures: dict[str, int] = {}
        self._opened_at: dict[str, float] = {}
        self._lock = threading.Lock()

    def allow(self, modality: str) -> bool:
        with self._lock:
            opened = self._opened_at.get(modality)
            if opened is None:
                return True
            if time.monotonic() - opened >= self._cooldown:
                self._opened_at.pop(modality, None)
                self._failures[modality] = 0
                return True
            return False

    def success(self, modality: str) -> None:
        with self._lock:
            self._failures[modality] = 0
            self._opened_at.pop(modality, None)

    def failure(self, modality: str) -> None:
        with self._lock:
            count = self._failures.get(modality, 0) + 1
            self._failures[modality] = count
            if count >= self._threshold:
                self._opened_at[modality] = time.monotonic()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "failures": dict(self._failures),
                "open": sorted(self._opened_at),
            }


@dataclass
class _Metrics:
    started: int = 0
    completed: int = 0
    partial: int = 0
    failed: int = 0
    cached: int = 0
    running: int = 0
    latencies: deque[float] = field(default_factory=lambda: deque(maxlen=200))
    per_modality: dict[str, dict[str, Any]] = field(
        default_factory=lambda: {
            name: {"runs": 0, "failures": 0, "latencies": deque(maxlen=100)}
            for name in MODALITIES
        }
    )


class ParallelScriptEngine:
    """Bounded DAG engine: text spine then parallel image/audio/video scripts."""

    def __init__(
        self,
        text_agent: Any = None,
        visual_agent: Any = None,
        *,
        text_runner: Optional[Callable[[Any], Any]] = None,
        visual_runner: Optional[Callable[[Any], Any]] = None,
        optimizer: Any = None,
        cache_ttl_seconds: float = 60.0,
        cache_entries: int = 128,
        breaker_threshold: int = 3,
        breaker_cooldown_seconds: float = 30.0,
    ) -> None:
        self._text_runner = text_runner or (
            getattr(text_agent, "run", None) if text_agent is not None else None
        )
        self._visual_runner = visual_runner or (
            getattr(visual_agent, "run", None) if visual_agent is not None else None
        )
        self._optimizer = optimizer
        self._cache = _BundleCache(cache_ttl_seconds, cache_entries)
        self._breaker = _CircuitBreaker(breaker_threshold, breaker_cooldown_seconds)
        self._metrics = _Metrics()
        self._lock = threading.Lock()

    # -- public API ---------------------------------------------------------

    def run(self, request: ScriptBundleRequest, *, use_cache: bool = True) -> ScriptBundle:
        req = request.normalised()
        started = time.monotonic()
        self._mark_started()
        plan_token = None
        plan = None
        try:
            from ai_model.generation.plan import GenerationPlan, active_plan

            plan = active_plan.get()
            if plan is None:
                plan = GenerationPlan.from_request(
                    self._plan_input(req), "campaign"
                )
                plan_token = active_plan.set(plan)

            arm_plan = (
                self._optimizer.plan(req.candidates)
                if self._optimizer is not None else []
            )
            cache_key = self._cache_key(req, plan, arm_plan)
            if use_cache:
                cached = self._cache.get(cache_key)
                if cached is not None:
                    self._mark_cached()
                    return cached

            text_script: Optional[ModalityScript] = None
            optimization: dict[str, Any] = {}
            spine: dict[str, str]
            text_deadline = started + min(req.timeout_seconds, 20.0)
            if "text" in req.modalities:
                text_script, optimization = self._text_candidates(
                    req, text_deadline, arm_plan
                )
                spine = self._spine(text_script, req)
            else:
                spine = self._fallback_spine(req)

            scripts: dict[str, ModalityScript] = {}
            if text_script is not None:
                scripts["text"] = text_script

            media = [m for m in MEDIA_OUTPUT_MODALITIES if m in req.modalities]
            media_started = time.monotonic()
            if media:
                workers = min(req.max_workers, len(media))
                executor = ThreadPoolExecutor(
                    max_workers=workers, thread_name_prefix="maxcore-script"
                )
                futures = {}
                for modality in media:
                    context = copy_context()
                    deadline = started + req.timeout_seconds
                    futures[executor.submit(
                        context.run,
                        self._media_stage,
                        modality,
                        req,
                        spine,
                        deadline,
                    )] = modality
                done, not_done = wait(
                    futures,
                    timeout=max(0.0, req.timeout_seconds - (time.monotonic() - started)),
                )
                for future in done:
                    modality = futures[future]
                    try:
                        scripts[modality] = future.result()
                    except Exception as exc:  # noqa: BLE001 - one modality must not kill the bundle
                        scripts[modality] = ModalityScript(
                            modality=modality,
                            status="failed",
                            error=f"{type(exc).__name__}: {exc}",
                        )
                for future in not_done:
                    modality = futures[future]
                    future.cancel()
                    scripts[modality] = ModalityScript(
                        modality=modality,
                        status="timeout",
                        error="modality deadline exceeded",
                    )
                    self._breaker.failure(modality)
                executor.shutdown(wait=False, cancel_futures=True)
                media_elapsed = (time.monotonic() - media_started) * 1000
            else:
                media_elapsed = 0.0

            for modality in req.modalities:
                scripts.setdefault(
                    modality,
                    ModalityScript(
                        modality=modality,
                        status="failed",
                        error="modality did not run",
                    ),
                )

            warnings = self._consistency_warnings(scripts, req)
            completed = sum(1 for s in scripts.values() if s.status == "completed")
            requested = len(req.modalities)
            if completed == requested:
                status = "completed"
            elif completed:
                status = "partial"
            else:
                status = "failed"

            elapsed_ms = (time.monotonic() - started) * 1000
            bundle = ScriptBundle(
                bundle_id=f"psb_{uuid.uuid4().hex}",
                created_at=time.time(),
                status=status,
                request=self._request_view(req),
                scripts=scripts,
                elapsed_ms=elapsed_ms,
                stage_ms={
                    "text": (
                        text_script.latency_ms if text_script is not None else 0.0
                    ),
                    "media_parallel": media_elapsed,
                },
                worker_count=req.max_workers if media else 1,
                plan_hash=getattr(plan, "plan_hash", ""),
                snapshot_id=(
                    getattr(plan, "snapshot_hash", None)
                    or self._current_snapshot_id()
                    or ""
                ),
                optimization=optimization,
                warnings=warnings,
            )
            if status == "completed":
                self._cache.put(cache_key, bundle)
            self._mark_finished(status)
            return bundle
        except Exception:
            self._mark_finished("failed")
            raise
        finally:
            if plan_token is not None:
                from ai_model.generation.plan import active_plan

                active_plan.reset(plan_token)

    def run_batch(
        self,
        requests: Iterable[ScriptBundleRequest],
        *,
        max_parallel: int = 2,
    ) -> list[Any]:
        items = list(requests)
        if not items:
            return []
        workers = int(_clamp(max_parallel, 1, MAX_BATCH_PARALLEL))
        results: list[Any] = [None] * len(items)
        with ThreadPoolExecutor(
            max_workers=workers, thread_name_prefix="maxcore-script-batch"
        ) as executor:
            futures = {
                executor.submit(self.run, item): index
                for index, item in enumerate(items)
            }
            for future in as_completed(futures):
                index = futures[future]
                try:
                    results[index] = future.result()
                except Exception as exc:  # noqa: BLE001 - batch keeps independent calls
                    results[index] = exc
        return results

    def status(self) -> dict[str, Any]:
        with self._lock:
            metrics = self._metrics
            latencies = sorted(metrics.latencies)
            per_modality = {}
            for name, row in metrics.per_modality.items():
                values = sorted(row["latencies"])
                per_modality[name] = {
                    "runs": row["runs"],
                    "failures": row["failures"],
                    "p50_ms": self._percentile(values, 50),
                    "p95_ms": self._percentile(values, 95),
                }
            return {
                "engine": ENGINE_VERSION,
                "schema": SCHEMA_VERSION,
                "modalities": list(MODALITIES),
                "text_model_available": self._text_runner is not None,
                "visual_model_available": self._visual_runner is not None,
                "requests": {
                    "started": metrics.started,
                    "completed": metrics.completed,
                    "partial": metrics.partial,
                    "failed": metrics.failed,
                    "cached": metrics.cached,
                    "running": metrics.running,
                },
                "latency_ms": {
                    "p50": self._percentile(latencies, 50),
                    "p95": self._percentile(latencies, 95),
                },
                "per_modality": per_modality,
                "cache_entries": self._cache.size(),
                "circuit": self._breaker.snapshot(),
                "optimizer": (
                    self._optimizer.status() if self._optimizer is not None
                    else {"enabled": False}
                ),
            }

    # -- stages -------------------------------------------------------------

    def _text_candidates(
        self,
        req: ScriptBundleRequest,
        deadline: float,
        arms: list[Any],
    ) -> tuple[ModalityScript, dict[str, Any]]:
        """Generate one text candidate per arm and serve the best score.

        Media stages still run once, from the winning spine.
        """
        if self._optimizer is None or not arms:
            return self._text_stage(req, deadline), {}
        rows: list[dict[str, Any]] = []
        scripts: list[tuple[dict[str, Any], ModalityScript]] = []
        count = len(arms)
        for index, arm in enumerate(arms):
            remaining = max(1, count - index)
            slot = max(2.0, (deadline - time.monotonic()) / remaining)
            candidate_deadline = min(deadline, time.monotonic() + slot)
            script = self._text_stage(
                req,
                candidate_deadline,
                variant_idx=arm.variant_idx,
                caption_length=arm.caption_length,
                cta_strength=arm.cta_strength,
            )
            row = {
                "id": f"sc_{uuid.uuid4().hex}",
                "arm": arm.name,
                "status": script.status,
                "score": None,
                "variant_idx": arm.variant_idx,
                "caption_length": arm.caption_length,
                "cta_strength": arm.cta_strength,
                "components": {},
                "reasons": [],
            }
            if script.status == "completed":
                critique = critique_content(script.content, {
                    "idea": req.idea,
                    "platform": req.platform,
                    "goal": req.goal,
                    "tone": req.tone,
                    "genre": req.genre,
                    "caption_length": arm.caption_length,
                    "awareness": req.awareness,
                })
                row["score"] = critique.score
                row["components"] = critique.components
                row["reasons"] = critique.reasons
            rows.append(row)
            scripts.append((row, script))
        completed = [item for item in scripts if item[0]["score"] is not None]
        if completed:
            chosen_row, chosen_script = max(
                completed, key=lambda item: item[0]["score"]
            )
        else:
            chosen_row, chosen_script = scripts[0]
        observations = [
            {
                "id": row["id"],
                "arm": row["arm"],
                "score": row["score"],
                "platform": req.platform,
                "goal": req.goal,
                "tone": req.tone,
                "genre": req.genre,
            }
            for row in rows if row["score"] is not None
        ]
        if observations:
            self._optimizer.observe(observations)
        return chosen_script, {
            "enabled": True,
            "policy": "ucb1",
            "requested_candidates": req.candidates,
            "evaluated_candidates": len(observations),
            "chosen_id": chosen_row["id"],
            "chosen_arm": chosen_row["arm"],
            "chosen_score": chosen_row["score"],
            "chosen_components": dict(chosen_row["components"]),
            "chosen_reasons": list(chosen_row["reasons"]),
            "candidates": [
                {
                    key: row[key]
                    for key in (
                        "id", "arm", "status", "score", "variant_idx",
                        "caption_length", "cta_strength",
                    )
                }
                for row in rows
            ],
        }

    def _text_stage(
        self,
        req: ScriptBundleRequest,
        deadline: float,
        *,
        variant_idx: int = 0,
        caption_length: str = "optimal",
        cta_strength: str = "medium",
    ) -> ModalityScript:
        def work() -> tuple[dict[str, Any], str]:
            if self._text_runner is None:
                raise RuntimeError("text model is unavailable")
            from ai_model.agents.script_agent import ScriptRequest

            response = self._text_runner(
                ScriptRequest(
                    idea=req.idea,
                    platform=req.platform,
                    goal=req.goal,
                    tone=req.tone,
                    awareness=req.awareness,
                    genre=req.genre,
                    target_audience=req.target_audience,
                    variant_idx=variant_idx,
                    caption_length=caption_length,
                    cta_strength=cta_strength,
                )
            )
            hook = _clean(getattr(response, "hook", ""), 400)
            body = _clean(getattr(response, "body", ""), 1600)
            cta = _clean(getattr(response, "cta", ""), 400)
            if not hook or not body or not cta:
                raise ValueError("text script is missing hook, body, or cta")
            for value in (hook, body, cta):
                if "<STAGE_" in value or "CONTROL_" in value:
                    raise ValueError("text script leaked generation controls")
            content = {
                "hook": hook,
                "body": body,
                "cta": cta,
                "caption": "\n\n".join((hook, body, cta)),
                "renderer_request": {
                    "mode": "content",
                    "prompt": req.idea,
                    "platform": req.platform,
                    "tone": req.tone,
                    "intent": req.goal,
                },
            }
            return content, str(getattr(response, "source", "model") or "model")

        return self._execute("text", work, deadline, req.retries)

    def _media_stage(
        self,
        modality: str,
        req: ScriptBundleRequest,
        spine: dict[str, str],
        deadline: float,
    ) -> ModalityScript:
        builders: dict[str, Callable[[], tuple[dict[str, Any], str]]] = {
            "image": lambda: self._image_script(req, spine),
            "audio": lambda: self._audio_script(req, spine),
            "video": lambda: self._video_script(req, spine),
        }
        return self._execute(modality, builders[modality], deadline, req.retries)

    def _execute(
        self,
        modality: str,
        work: Callable[[], tuple[dict[str, Any], str]],
        deadline: float,
        retries: int,
    ) -> ModalityScript:
        if not self._breaker.allow(modality):
            return ModalityScript(
                modality=modality,
                status="circuit_open",
                error="modality circuit is open after repeated failures",
            )
        started = time.monotonic()
        attempts = 0
        last_error = ""
        while attempts <= retries:
            attempts += 1
            if time.monotonic() >= deadline:
                self._breaker.failure(modality)
                return ModalityScript(
                    modality=modality,
                    status="timeout",
                    error="modality deadline exceeded",
                    latency_ms=(time.monotonic() - started) * 1000,
                    attempts=attempts,
                )
            try:
                content, source = work()
                self._breaker.success(modality)
                self._record_modality(modality, True, (time.monotonic() - started) * 1000)
                warnings = content.get("warnings", []) if isinstance(content, dict) else []
                return ModalityScript(
                    modality=modality,
                    status="completed",
                    content=content,
                    source=source,
                    latency_ms=(time.monotonic() - started) * 1000,
                    attempts=attempts,
                    warnings=list(warnings) if isinstance(warnings, list) else [],
                )
            except Exception as exc:  # noqa: BLE001 - retry policy owns the failure
                last_error = f"{type(exc).__name__}: {exc}"
                if attempts <= retries:
                    backoff = min(0.25, 0.05 * (2 ** (attempts - 1)))
                    time.sleep(max(0.0, min(backoff, deadline - time.monotonic())))
        self._breaker.failure(modality)
        self._record_modality(modality, False, (time.monotonic() - started) * 1000)
        return ModalityScript(
            modality=modality,
            status="failed",
            error=last_error or "modality failed",
            latency_ms=(time.monotonic() - started) * 1000,
            attempts=attempts,
        )

    # -- script builders ----------------------------------------------------

    def _image_script(
        self, req: ScriptBundleRequest, spine: dict[str, str]
    ) -> tuple[dict[str, Any], str]:
        brief = self._brief("image", req)
        prompt = ""
        layout = getattr(brief, "layout", "") or "square_1_1"
        color = "high_contrast"
        source = "deterministic"
        warnings: list[str] = []
        if self._visual_runner is not None:
            try:
                from ai_model.agents.visual_spec_agent import VisualSpecRequest

                visual = self._visual_runner(
                    VisualSpecRequest(
                        idea=req.idea,
                        platform=req.platform,
                        tone=req.tone,
                        awareness=req.awareness,
                    )
                )
                prompt = _clean(getattr(visual, "thumbnail_prompt", ""), 1000)
                layout = getattr(visual, "layout", "") or layout
                color = getattr(visual, "color_scheme", "") or color
                if prompt and self._looks_garbled(prompt, req):
                    warnings.append("visual model output failed readability; using deterministic prompt")
                    prompt = ""
                else:
                    source = "visual_spec_agent"
            except Exception as exc:  # noqa: BLE001 - a script can still be planned
                warnings.append(f"visual model unavailable: {type(exc).__name__}")
        if not prompt:
            prompt = (
                f"Eye-catching {req.tone} {req.genre or 'music'} visual for "
                f"{req.idea}, {color.replace('_', ' ')}, platform-ready, no text artifacts"
            )
        aspect = req.aspect_ratio or getattr(brief, "aspect_ratio", "") or "1:1"
        content = {
            "prompt": prompt,
            "headline": spine["hook"][:90],
            "alt_text": f"{req.idea} — {req.tone} {req.genre or 'music'} cover art",
            "layout": layout,
            "color_scheme": color,
            "aspect_ratio": aspect,
            "style_tags": list(getattr(brief, "keywords", []) or [])[:6],
            "renderer_request": {
                "prompt": prompt,
                "slots": [
                    {
                        "id": "parallel",
                        "platform": req.platform,
                        "purpose": req.goal,
                        "aspect_ratio": aspect,
                    }
                ],
                "style": req.tone,
                "genre": req.genre,
                "mood": getattr(brief, "mood", "") or req.tone,
            },
            "warnings": warnings,
        }
        self._validate_script("image", content)
        return content, source

    def _audio_script(
        self, req: ScriptBundleRequest, spine: dict[str, str]
    ) -> tuple[dict[str, Any], str]:
        brief = self._brief("audio", req)
        technique = self._technique(req)
        bpm = getattr(brief, "bpm", None)
        try:
            bpm = float(bpm) if bpm is not None else 120.0
        except (TypeError, ValueError):
            bpm = 120.0
        bpm = _clamp(bpm, 40.0, 220.0)
        key = str(
            getattr(brief, "key", "")
            or (getattr(technique, "key", None) or "C minor")
        )
        duration = _clamp(req.duration_seconds, 5.0, 60.0)
        energy = _clamp(float(getattr(technique, "energy", 0.55)), 0.0, 1.0)
        genre = req.genre or "music"
        mood = getattr(brief, "mood", "") or req.tone
        sections = self._audio_sections(duration, energy)
        content = {
            "concept": (
                f"{mood} {genre} cue for {req.idea}. Build the first 3 seconds "
                f"around the hook, then leave room for the voiceover."
            ),
            "genre": genre,
            "mood": mood,
            "bpm": round(bpm, 1),
            "key": key,
            "duration_seconds": round(duration, 2),
            "energy": round(energy, 3),
            "structure": sections,
            "instrumentation": self._instrumentation(genre, mood),
            "vocal_direction": f"{req.tone} delivery; keep the first line clear and close.",
            "sfx": ["riser into the hook", "short impact on the CTA", "room tone under the voiceover"],
            "mix_notes": [
                "duck the music 3 dB under the voiceover",
                "keep the low end mono below 120 Hz",
                "target -14 LUFS integrated",
            ],
            "voiceover": _clean(spine["caption"], 900),
            "renderer_request": {
                "prompt": f"{genre} {mood} for {req.idea}",
                "genre": genre,
                "mood": mood,
                "target_bpm": round(bpm, 1),
                "target_key": key,
                "duration": round(duration, 2),
                "platform": req.platform,
                "intent": req.goal,
            },
        }
        self._validate_script("audio", content)
        return content, "awareness-conditioned-audio-plan"

    def _video_script(
        self, req: ScriptBundleRequest, spine: dict[str, str]
    ) -> tuple[dict[str, Any], str]:
        brief = self._brief("video", req)
        technique = self._technique(req)
        duration = _clamp(req.duration_seconds, 5.0, 30.0)
        aspect = req.aspect_ratio or getattr(brief, "aspect_ratio", "") or "9:16"
        camera = getattr(brief, "camera_motion", "") or "slow push in"
        lighting = getattr(brief, "lighting", "") or "cinematic contrast"
        grade = getattr(technique, "color_grade", lambda: "cinematic")()
        scenes = self._video_scenes(
            duration=duration,
            idea=req.idea,
            spine=spine,
            camera=camera,
            lighting=lighting,
            grade=grade,
        )
        content = {
            "title": req.idea,
            "logline": _clean(spine["body"], 300),
            "aspect_ratio": aspect,
            "duration_seconds": round(duration, 2),
            "fps": 30,
            "scenes": scenes,
            "voiceover": _clean(spine["caption"], 1200),
            "music_cue": (
                f"{req.genre or 'music'} at {getattr(brief, 'bpm', None) or 120} BPM; "
                "enter on the first cut and lift on the CTA."
            ),
            "cta_frame": {
                "text": spine["cta"],
                "duration_seconds": round(min(3.0, duration * 0.2), 2),
            },
            "renderer_request": {
                "hook": spine["hook"],
                "body": spine["body"],
                "cta": spine["cta"],
                "platform": req.platform,
                "aspect_ratio": aspect,
                "duration": round(duration, 2),
                "template": "cinematic_promo",
                "quality": "operational",
            },
        }
        self._validate_script("video", content)
        return content, "awareness-conditioned-video-plan"

    # -- helpers ------------------------------------------------------------

    def _looks_garbled(self, text: str, req: ScriptBundleRequest) -> bool:
        if any(marker in text for marker in ("<STAGE_", "<PLATFORM_", "CONTROL_")):
            return True
        words = text.lower().split()
        if not 4 <= len(words) <= 120:
            return True
        trigrams = [tuple(words[i:i + 3]) for i in range(max(0, len(words) - 2))]
        if trigrams and max(trigrams.count(row) for row in set(trigrams)) > 2:
            return True
        try:
            from ai_model.request_intelligence import looks_garbled

            return bool(looks_garbled(
                text,
                whitelist=f"{req.idea} {req.tone} {req.genre} {req.platform} {req.target_audience}",
            ))
        except Exception:  # noqa: BLE001 - optional quality guard
            return False

    def _brief(self, modality: str, req: ScriptBundleRequest) -> Any:
        from ai_model.request_intelligence import build_brief

        return build_brief(
            modality=modality,
            platform=req.platform,
            topic=req.idea,
            goal=req.goal,
            tone=req.tone,
            genre=req.genre or None,
            extra=req.target_audience or None,
            mood=req.tone,
            bpm=req.bpm,
            key=req.key or None,
            awareness=req.awareness,
        )

    def _technique(self, req: ScriptBundleRequest) -> Any:
        try:
            from ai_model.generation.technique import extract_technique

            return extract_technique(
                idea=req.idea,
                genre=req.genre,
                tone=req.tone,
                mood=req.tone,
                bpm=120.0,
                seed=req.seed or None,
                with_audio=True,
            )
        except Exception:  # noqa: BLE001 - deterministic script still valid
            return None

    def _spine(self, text_script: Optional[ModalityScript], req: ScriptBundleRequest) -> dict[str, str]:
        if text_script is not None and text_script.status == "completed":
            content = text_script.content
            return {
                "hook": str(content.get("hook", "")),
                "body": str(content.get("body", "")),
                "cta": str(content.get("cta", "")),
                "caption": str(content.get("caption", "")),
            }
        return self._fallback_spine(req)

    def _fallback_spine(self, req: ScriptBundleRequest) -> dict[str, str]:
        hook = f"{req.idea} is here."
        body = (
            f"A {req.tone} {req.genre or 'music'} release for {req.platform}. "
            f"Made for {req.target_audience or 'the people who need it now'}."
        )
        cta = f"Stream {req.idea} now."
        return {
            "hook": hook,
            "body": body,
            "cta": cta,
            "caption": "\n\n".join((hook, body, cta)),
        }

    def _audio_sections(self, duration: float, energy: float) -> list[dict[str, Any]]:
        points = [0.0, 0.15, 0.4, 0.64, 0.86, 1.0]
        labels = ["intro", "verse", "hook", "verse 2", "outro"]
        directions = [
            "Set the mood with filtered keys and a short vocal texture.",
            "Bring in the beat and keep the first line intelligible.",
            "Open the low end and double the hook vocal.",
            "Drop the drums for one beat, then return with the counter-melody.",
            "Hold the final chord and leave room for the CTA.",
        ]
        return [
            {
                "section": labels[index],
                "start_seconds": round(duration * points[index], 2),
                "end_seconds": round(duration * points[index + 1], 2),
                "direction": directions[index],
                "intensity": round(_clamp(energy + (0.15 if index == 2 else 0.0), 0.0, 1.0), 3),
            }
            for index in range(len(labels))
        ]

    def _instrumentation(self, genre: str, mood: str) -> list[str]:
        text = f"{genre} {mood}".lower()
        if any(token in text for token in ("drill", "trap", "phonk", "dark")):
            return ["808 bass", "sharp hi-hats", "dark piano", "wide pad"]
        if any(token in text for token in ("afro", "latin", "dance", "pop")):
            return ["log drum", "shaker", "bright pluck", "warm bass"]
        if any(token in text for token in ("rnb", "soul", "jazz", "calm")):
            return ["electric piano", "soft drums", "upright bass", "room reverb"]
        return ["drum kit", "bass", "keys", "texture pad"]

    def _video_scenes(
        self,
        *,
        duration: float,
        idea: str,
        spine: dict[str, str],
        camera: str,
        lighting: str,
        grade: str,
    ) -> list[dict[str, Any]]:
        count = 4 if duration < 18 else 5
        weights = [0.18, 0.24, 0.24, 0.2, 0.14][:count]
        total = sum(weights)
        cuts = [0.0]
        for weight in weights:
            cuts.append(cuts[-1] + duration * weight / total)
        descriptions = [
            f"Open on a close detail that introduces {idea}; hold long enough to read the hook.",
            f"Cut to the artist or the record in motion. Use a clean {camera} move.",
            "Show the strongest visual moment on the hook. Match the cut to the first downbeat.",
            "Step back to the wider scene and let the CTA land on a clear frame.",
            f"End on the title {idea} with the call to action.",
        ]
        shots = ["macro", "medium", "wide", "medium", "close"]
        transitions = ["cut", "whip pan", "cut", "dissolve", "cut"]
        scenes = []
        for index in range(count):
            start = cuts[index]
            end = cuts[index + 1]
            on_screen = spine["hook"] if index == 0 else (
                spine["cta"] if index == count - 1 else ""
            )
            scenes.append(
                {
                    "index": index + 1,
                    "start_seconds": round(start, 2),
                    "end_seconds": round(end, 2),
                    "shot": shots[index],
                    "camera": camera if index in (1, 2, 3) else "static",
                    "lighting": lighting,
                    "color_grade": grade,
                    "description": descriptions[index],
                    "on_screen_text": on_screen,
                    "transition": transitions[index],
                }
            )
        return scenes

    def _validate_script(self, modality: str, content: dict[str, Any]) -> None:
        if modality == "image":
            if not str(content.get("prompt", "")).strip():
                raise ValueError("image prompt is empty")
        elif modality == "audio":
            bpm = content.get("bpm")
            if not isinstance(bpm, (int, float)) or not 40 <= float(bpm) <= 220:
                raise ValueError("audio bpm is outside 40-220")
            sections = content.get("structure")
            if not isinstance(sections, list) or len(sections) != 5:
                raise ValueError("audio structure must have five sections")
            if abs(float(sections[-1]["end_seconds"]) - float(content["duration_seconds"])) > 0.05:
                raise ValueError("audio sections do not reach the requested duration")
        elif modality == "video":
            scenes = content.get("scenes")
            if not isinstance(scenes, list) or not 1 <= len(scenes) <= 8:
                raise ValueError("video must have one to eight scenes")
            duration = float(content.get("duration_seconds", 0))
            if duration <= 0:
                raise ValueError("video duration must be positive")
            previous_end = 0.0
            for scene in scenes:
                if float(scene["start_seconds"]) < previous_end - 0.01:
                    raise ValueError("video scenes overlap")
                if float(scene["end_seconds"]) <= float(scene["start_seconds"]):
                    raise ValueError("video scene has no duration")
                previous_end = float(scene["end_seconds"])
            if previous_end > duration + 0.1:
                raise ValueError("video scenes exceed the requested duration")

    def _consistency_warnings(
        self, scripts: dict[str, ModalityScript], req: ScriptBundleRequest
    ) -> list[str]:
        warnings = []
        for name, script in scripts.items():
            warnings.extend(f"{name}: {warning}" for warning in script.warnings)
        text = scripts.get("text")
        image = scripts.get("image")
        video = scripts.get("video")
        audio = scripts.get("audio")
        if text and text.status == "completed" and image and image.status == "completed":
            hook = str(text.content.get("hook", "")).strip().lower()
            headline = str(image.content.get("headline", "")).strip().lower()
            if headline and hook and headline[:30] not in hook:
                warnings.append("image headline is not grounded in the text hook")
        if text and text.status == "completed" and video and video.status == "completed":
            cta = str(text.content.get("cta", "")).strip()
            frame = str(video.content.get("cta_frame", {}).get("text", "")).strip()
            if cta and frame and cta != frame:
                warnings.append("video CTA differs from the text CTA")
        if audio and audio.status == "completed" and video and video.status == "completed":
            audio_duration = float(audio.content.get("duration_seconds", 0))
            video_duration = float(video.content.get("duration_seconds", 0))
            if abs(audio_duration - video_duration) > 2.0:
                warnings.append("audio and video durations differ by more than 2 seconds")
        if text and text.source in {"deterministic", "live_awareness"}:
            warnings.append(f"text spine source is {text.source}")
        if req.platform and req.platform not in {
            "instagram", "tiktok", "youtube", "x", "facebook", "linkedin",
            "threads", "google_business",
        }:
            warnings.append("platform is not in the closed social platform registry")
        return warnings

    def _plan_input(self, req: ScriptBundleRequest) -> dict[str, Any]:
        return {
            "topic": req.idea,
            "platform": req.platform,
            "goal": req.goal,
            "tone": req.tone,
            "genre": req.genre,
            "bpm": req.bpm,
            "key": req.key,
            "modalities": list(req.modalities),
            "seed": req.seed,
            "awareness": req.awareness,
        }

    def _request_view(self, req: ScriptBundleRequest) -> dict[str, Any]:
        return {
            "idea": req.idea,
            "platform": req.platform,
            "goal": req.goal,
            "tone": req.tone,
            "genre": req.genre,
            "target_audience": req.target_audience,
            "bpm": req.bpm,
            "key": req.key,
            "modalities": list(req.modalities),
            "duration_seconds": req.duration_seconds,
            "aspect_ratio": req.aspect_ratio,
            "max_workers": req.max_workers,
            "timeout_seconds": req.timeout_seconds,
            "retries": req.retries,
            "candidates": req.candidates,
        }

    def _cache_key(
        self,
        req: ScriptBundleRequest,
        plan: Any,
        arms: Optional[list[Any]] = None,
    ) -> str:
        return _digest(
            {
                "request": self._request_view(req),
                "awareness": _digest(req.awareness),
                "plan": getattr(plan, "plan_hash", ""),
                "candidates": req.candidates,
                "arms": [getattr(arm, "name", "") for arm in (arms or [])],
            }
        )

    def _current_snapshot_id(self) -> Optional[str]:
        try:
            from ai_model.awareness import current_snapshot

            snapshot = current_snapshot()
            return getattr(snapshot, "id", None)
        except Exception:  # noqa: BLE001 - optional provenance
            return None

    def _percentile(self, values: list[float], percentile: int) -> float:
        if not values:
            return 0.0
        index = int(round((percentile / 100.0) * (len(values) - 1)))
        return round(values[index], 1)

    def _mark_started(self) -> None:
        with self._lock:
            self._metrics.started += 1
            self._metrics.running += 1

    def _mark_cached(self) -> None:
        with self._lock:
            self._metrics.cached += 1
            self._metrics.running = max(0, self._metrics.running - 1)

    def _mark_finished(self, status: str) -> None:
        with self._lock:
            self._metrics.running = max(0, self._metrics.running - 1)
            if status == "completed":
                self._metrics.completed += 1
            elif status == "partial":
                self._metrics.partial += 1
            else:
                self._metrics.failed += 1

    def _record_modality(self, modality: str, ok: bool, latency_ms: float) -> None:
        with self._lock:
            row = self._metrics.per_modality[modality]
            row["runs"] += 1
            if not ok:
                row["failures"] += 1
            row["latencies"].append(latency_ms)
            self._metrics.latencies.append(latency_ms)


def script_bundle_training_records(bundle: ScriptBundle) -> list[dict[str, Any]]:
    """Convert one bundle into trainer records. Awareness text is never copied."""
    records: list[dict[str, Any]] = []
    request = bundle.request
    for modality in MODALITIES:
        script = bundle.scripts.get(modality)
        if script is None or script.status != "completed":
            continue
        completion = _script_text(modality, script.content)
        if not completion.strip():
            continue
        records.append(
            {
                "schema": SCHEMA_VERSION,
                "id": f"{bundle.bundle_id}:{modality}",
                "bundle_id": bundle.bundle_id,
                "content_type": modality,
                "platform": request.get("platform", ""),
                "goal": request.get("goal", ""),
                "tone": request.get("tone", ""),
                "genre": request.get("genre", ""),
                "topic": request.get("idea", ""),
                "prompt": (
                    f"<PLATFORM_{str(request.get('platform', '')).upper()}> "
                    f"<MODALITY_{modality.upper()}> {request.get('idea', '')}"
                ),
                "completion": completion,
                "script": script.content,
                "source": script.source,
                "awareness_snapshot_id": bundle.snapshot_id,
                "generation_plan_hash": bundle.plan_hash,
                "timestamp": bundle.created_at,
            }
        )
    return records


def _script_text(modality: str, content: dict[str, Any]) -> str:
    if modality == "text":
        return str(content.get("caption", "")).strip()
    if modality == "image":
        return "\n".join(
            part
            for part in (
                f"Image prompt: {content.get('prompt', '')}",
                f"Headline: {content.get('headline', '')}",
                f"Alt text: {content.get('alt_text', '')}",
                f"Layout: {content.get('layout', '')} / {content.get('aspect_ratio', '')}",
                f"Palette: {content.get('color_scheme', '')}",
            )
            if part.strip()
        )
    if modality == "audio":
        sections = "; ".join(
            f"{row.get('section')} {row.get('start_seconds')}-{row.get('end_seconds')}s: "
            f"{row.get('direction', '')}"
            for row in content.get("structure", [])
        )
        return "\n".join(
            part
            for part in (
                f"Audio concept: {content.get('concept', '')}",
                f"Genre: {content.get('genre', '')}; mood: {content.get('mood', '')}",
                f"Tempo: {content.get('bpm', '')} BPM; key: {content.get('key', '')}",
                f"Instrumentation: {', '.join(content.get('instrumentation', []))}",
                f"Structure: {sections}",
                f"Voiceover: {content.get('voiceover', '')}",
            )
            if part.strip()
        )
    if modality == "video":
        scenes = " ".join(
            f"Scene {row.get('index')} ({row.get('start_seconds')}-{row.get('end_seconds')}s, "
            f"{row.get('shot')}): {row.get('description', '')} "
            f"On screen: {row.get('on_screen_text', '') or 'none'}."
            for row in content.get("scenes", [])
        )
        return "\n".join(
            part
            for part in (
                f"Video logline: {content.get('logline', '')}",
                f"Aspect: {content.get('aspect_ratio', '')}; duration: {content.get('duration_seconds', '')}s",
                scenes,
                f"Voiceover: {content.get('voiceover', '')}",
            )
            if part.strip()
        )
    return ""


def export_training_jsonl(
    bundles: Iterable[ScriptBundle], output_path: str | os.PathLike[str]
) -> int:
    """Write trainer records atomically. Returns the number of records."""
    path = Path(output_path)
    if path.exists() and path.is_symlink():
        raise ScriptEngineError("training output cannot be a symlink")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    records: list[dict[str, Any]] = []
    for bundle in bundles:
        if not isinstance(bundle, ScriptBundle):
            raise ScriptEngineError("training export expects ScriptBundle objects")
        records.extend(bundle.training_records())
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("w", encoding="utf-8") as stream:
            for record in records:
                stream.write(json.dumps(record, ensure_ascii=False, sort_keys=True))
                stream.write("\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink(missing_ok=True)
    return len(records)
