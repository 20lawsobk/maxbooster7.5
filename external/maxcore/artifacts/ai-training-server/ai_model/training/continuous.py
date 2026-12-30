"""The loop that keeps training a model while it serves, whichever model that is."""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

from ai_model.training.awareness_curriculum import DEFAULT_MIN_GAIN


@dataclass
class ContinuousTrainService:
    """Single-owner background trainer with an optional continuous loop.

    One loop for every model that MaxCore trains while it serves. A subclass
    says how its model is trained, judged, loaded and kept.

    The lifecycle mirrors the platform self-evolution engine: one owner, a
    start/stop gate, an immediate first cycle, a fixed interval, overlap
    protection, durable cycle state, and honest status. A cycle trains one
    operational checkpoint, validates it on the held-out split, and installs
    it through ``on_ready``. A failed cycle leaves the served model untouched
    and the loop continues on its next interval.
    """

    engine_factory: Callable[[], Any]
    on_ready: Optional[Callable[[dict], None]] = None
    continuous: bool = False
    interval_seconds: int = 3600
    min_gain: float = DEFAULT_MIN_GAIN
    _champion: Optional[dict] = field(default=None, repr=False)
    _lock: Any = field(default_factory=threading.RLock)
    _thread: Optional[threading.Thread] = None
    _stop: threading.Event = field(default_factory=threading.Event)
    _wake: threading.Event = field(default_factory=threading.Event)
    _cycle_guard: threading.Lock = field(default_factory=threading.Lock)
    _persist_lock: threading.Lock = field(default_factory=threading.Lock)
    _run_kwargs: dict = field(default_factory=dict)
    _state: dict = field(
        default_factory=lambda: {
            "training": "idle",
            "running": False,
            "loop_running": False,
            "continuous": False,
            "interval_seconds": 3600,
            "cycle": 0,
            "next_run_at": None,
            "interval_healthy": False,
            "loaded": False,
            "run_id": None,
            "started_at": None,
            "finished_at": None,
            "error": None,
            "last_error": None,
            "report": None,
            "adapter_status": None,
            "champion": None,
            "last_candidate": None,
            "promotions": 0,
            "rejections": 0,
            "history": [],
        }
    )

    label = "Training"
    thread_name = "model-trainer"

    # ── What a subclass provides ─────────────────────────────────────────────
    def state_directory(self) -> Path:
        raise NotImplementedError

    def load_champion(self) -> Optional[dict]:
        raise NotImplementedError

    def train(self, engine: Any, options: dict) -> Optional[dict]:
        """Train one candidate. None means that there is nothing new to learn."""
        raise NotImplementedError

    def decide(self, report: dict) -> dict:
        raise NotImplementedError

    def load_adapter(self, report: dict) -> Any:
        raise NotImplementedError

    def publish(self, report: dict, cycle: int) -> dict:
        raise NotImplementedError

    def __post_init__(self) -> None:
        self.interval_seconds = max(60, min(86400, int(self.interval_seconds)))
        self.min_gain = max(0.0, min(0.5, float(self.min_gain)))
        self._champion = self.load_champion()
        self._state.update(
            continuous=bool(self.continuous),
            interval_seconds=self.interval_seconds,
            min_gain=self.min_gain,
            champion=self._champion_summary(),
        )
        self._restore_state()

    def _champion_summary(self) -> Optional[dict]:
        if not self._champion:
            return None
        return {
            "run_id": self._champion.get("run_id"),
            "checkpoint_sha256": self._champion.get("checkpoint_sha256"),
            "holdout_bits_per_character": self._champion.get(
                "holdout_bits_per_character"
            ),
            "awareness_snapshot_id": self._champion.get("awareness_snapshot_id"),
            "promoted_at": self._champion.get("promoted_at"),
            "cycle": self._champion.get("cycle"),
        }

    def status(self) -> dict:
        with self._lock:
            state = json.loads(json.dumps(self._state))
        # Same health rule as the self-evolution engine: a sleeping loop is
        # healthy while its next run is not more than half an interval late.
        if state.get("loop_running") and state.get("running"):
            state["interval_healthy"] = True
        elif state.get("loop_running") and state.get("next_run_at"):
            interval = float(state.get("interval_seconds") or 0)
            state["interval_healthy"] = (
                time.time() < float(state["next_run_at"]) + interval * 0.5
            )
        else:
            state["interval_healthy"] = False
        return state

    def start(self, **kwargs) -> dict:
        """Run now. Wake a sleeping loop instead of starting a second one."""
        with self._lock:
            self._run_kwargs = dict(kwargs)
            if self._thread is not None and self._thread.is_alive():
                if self._state["running"]:
                    # The cycle guard is honest: never overlap two trainers.
                    return {"started": False, "status": self.status()}
                self._state.update(
                    training="starting",
                    error=None,
                    started_at=time.time(),
                    finished_at=None,
                )
                self._wake.set()
                return {"started": True, "woke": True, "status": self.status()}
            self._stop.clear()
            self._wake.clear()
            self._state.update(
                training="starting",
                running=True,
                loop_running=bool(self.continuous),
                continuous=bool(self.continuous),
                interval_seconds=self.interval_seconds,
                error=None,
                started_at=time.time(),
                finished_at=None,
                next_run_at=None,
            )
            target = self._loop if self.continuous else self._run_once
            self._thread = threading.Thread(
                target=target, name=self.thread_name, daemon=True
            )
            self._thread.start()
        self._persist()
        return {"started": True, "status": self.status()}

    def stop(self) -> dict:
        """Stop the loop after the active cycle, if any. Never kills a thread."""
        with self._lock:
            # Keep the configured mode so a later start resumes the loop.
            self._state["continuous"] = False
            self._stop.set()
            self._wake.set()
            if self._state["running"]:
                self._state["training"] = "stopping"
            else:
                self._state.update(training="stopped", next_run_at=None)
        self._persist()
        return {"stopped": True, "status": self.status()}

    def _loop(self) -> None:
        try:
            while not self._stop.is_set():
                self._run_cycle()
                if self._stop.is_set() or not self.continuous:
                    break
                with self._lock:
                    self._state.update(
                        training="sleeping",
                        running=False,
                        next_run_at=time.time() + self.interval_seconds,
                    )
                self._persist()
                self._wake.wait(self.interval_seconds)
                self._wake.clear()
        finally:
            with self._lock:
                self._state.update(
                    training="stopped",
                    running=False,
                    loop_running=False,
                    next_run_at=None,
                )
            self._persist()

    def _run_once(self) -> None:
        try:
            self._run_cycle()
        finally:
            with self._lock:
                self._state.update(running=False, loop_running=False)
            self._persist()

    def _run_cycle(self) -> None:
        if not self._cycle_guard.acquire(blocking=False):
            return
        try:
            with self._lock:
                self._state.update(
                    training="running",
                    running=True,
                    error=None,
                    next_run_at=None,
                )
                kwargs = dict(self._run_kwargs)
            try:
                engine = self.engine_factory()
                report = self.train(engine, kwargs)
                if report is None:
                    # Nothing new to learn from. The served model stays as it is.
                    with self._lock:
                        self._state.update(
                            training="up_to_date", running=False, error=None,
                            finished_at=time.time(),
                        )
                    return
                candidate_bpc = (report.get("holdout") or {}).get(
                    "bits_per_character"
                )
                decision = self.decide(report)
                promoted = bool(decision["promote"])
                with self._lock:
                    cycle = int(self._state.get("cycle", 0)) + 1
                adapter_status = None
                if promoted:
                    # Load and verify the candidate before any pointer moves.
                    # A corrupt checkpoint must never become the champion.
                    adapter = self.load_adapter(report)
                    adapter_status = adapter.status()
                    self._champion = self.publish(report, cycle)
                    if self.on_ready is not None:
                        self.on_ready(report, adapter)
                else:
                    # A rejected candidate changes nothing that is served.
                    adapter_status = self._state.get("adapter_status")
                with self._lock:
                    history = list(self._state.get("history") or [])
                    history.append(
                        {
                            "cycle": cycle,
                            "status": "promoted" if promoted else "candidate_rejected",
                            "run_id": report.get("run_id"),
                            "validation_loss": report.get("validation_loss"),
                            "perplexity": report.get("perplexity"),
                            "holdout_bits_per_character": candidate_bpc,
                            "promoted": promoted,
                            "promotion_reason": decision["reason"],
                            "elapsed_seconds": report.get("elapsed_seconds"),
                            "finished_at": time.time(),
                            "error": None,
                        }
                    )
                    self._state.update(
                        training="trained",
                        running=False,
                        loaded=self._champion is not None,
                        run_id=report["run_id"],
                        finished_at=time.time(),
                        report=report,
                        adapter_status=adapter_status,
                        champion=self._champion_summary(),
                        last_candidate={
                            "run_id": report.get("run_id"),
                            "holdout_bits_per_character": candidate_bpc,
                            "decision": decision,
                            "at": time.time(),
                        },
                        promotions=int(self._state.get("promotions", 0))
                        + (1 if promoted else 0),
                        rejections=int(self._state.get("rejections", 0))
                        + (0 if promoted else 1),
                        error=None,
                        last_error=None,
                        cycle=cycle,
                        history=history[-20:],
                    )
                outcome = "promoted" if promoted else "kept champion"
                print(
                    f"[{self.label}] cycle {cycle} trained "
                    f"run={report['run_id']} ppl={report.get('perplexity')} "
                    f"bpc={candidate_bpc} {outcome}",
                    flush=True,
                )
            except Exception as exc:
                with self._lock:
                    error = f"{type(exc).__name__}: {exc}"
                    history = list(self._state.get("history") or [])
                    history.append(
                        {
                            "cycle": int(self._state.get("cycle", 0)) + 1,
                            "status": "failed",
                            "run_id": None,
                            "validation_loss": None,
                            "perplexity": None,
                            "elapsed_seconds": None,
                            "finished_at": time.time(),
                            "error": error,
                        }
                    )
                    self._state.update(
                        training="failed",
                        running=False,
                        error=error,
                        last_error=error,
                        finished_at=time.time(),
                        cycle=int(self._state.get("cycle", 0)) + 1,
                        history=history[-20:],
                    )
                print(f"[{self.label}] cycle failed: {error}", flush=True)
        finally:
            self._cycle_guard.release()
            self._persist()

    def _state_path(self) -> Path:
        return self.state_directory() / "continuous.json"

    def _persist(self) -> None:
        """Write bounded scheduler state so restarts keep cycle history.

        A dedicated write lock serializes snapshots and file writes. Without
        it, a stop write that captured "sleeping" could land after the loop's
        final "stopped" write.
        """
        try:
            with self._persist_lock:
                with self._lock:
                    payload = {
                        key: self._state.get(key)
                        for key in (
                            "cycle", "training", "continuous", "interval_seconds",
                            "next_run_at", "run_id", "last_error", "history",
                            "champion", "last_candidate", "promotions",
                            "rejections", "min_gain",
                        )
                    }
                    payload["saved_at"] = time.time()
                target = self._state_path()
                fd, temporary = tempfile.mkstemp(prefix=".continuous-", dir=target.parent)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as stream:
                        json.dump(payload, stream, indent=2, sort_keys=True)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(temporary, target)
                    directory_fd = os.open(target.parent, os.O_RDONLY)
                    try:
                        os.fsync(directory_fd)
                    finally:
                        os.close(directory_fd)
                except Exception:
                    try:
                        os.unlink(temporary)
                    except OSError:
                        pass
                    raise
        except Exception as exc:
            print(f"[{self.label}] scheduler state persist failed: {exc}", flush=True)

    def _restore_state(self) -> None:
        try:
            path = self._state_path()
            if path.is_symlink() or not path.is_file():
                return
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return
            history = data.get("history")
            with self._lock:
                self._state.update(
                    cycle=max(0, int(data.get("cycle") or 0)),
                    history=(history[-20:] if isinstance(history, list) else []),
                    last_error=data.get("last_error"),
                    promotions=max(0, int(data.get("promotions") or 0)),
                    rejections=max(0, int(data.get("rejections") or 0)),
                    champion=self._champion_summary(),
                    continuous=bool(self.continuous),
                    interval_seconds=self.interval_seconds,
                )
        except Exception:
            # Corrupt scheduler state must never stop a training run.
            return
