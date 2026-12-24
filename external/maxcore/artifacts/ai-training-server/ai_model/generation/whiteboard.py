"""Bounded process-memory storage for active generation plans.

The application account is the durable request record. MaxCore keeps a plan
only while its local execution is active, then clears the whiteboard entry.
"""
from __future__ import annotations

import re
import threading


class GenerationWhiteboard:
    def __init__(self, max_active: int = 256):
        if type(max_active) is not int or max_active < 1:
            raise ValueError("max_active must be a positive integer")
        self._max_active = max_active
        self._plans: dict[str, object] = {}
        self._metadata: dict[str, dict] = {}
        self._lock = threading.RLock()

    def retain(self, job_id: str, plan: object, metadata: object = None) -> None:
        if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job_id):
            raise ValueError("Invalid generation whiteboard job identifier")
        if metadata is not None:
            metadata = metadata.to_dict() if hasattr(metadata, "to_dict") else metadata
            if not isinstance(metadata, dict):
                raise ValueError("Generation whiteboard metadata must be a mapping")
        with self._lock:
            if job_id not in self._plans and len(self._plans) >= self._max_active:
                raise RuntimeError("Generation whiteboard capacity is full")
            self._plans[job_id] = plan
            if metadata is not None:
                self._metadata[job_id] = dict(metadata)
            else:
                self._metadata.pop(job_id, None)

    def get(self, job_id: str):
        with self._lock:
            return self._plans.get(job_id)

    def get_metadata(self, job_id: str) -> dict | None:
        with self._lock:
            metadata = self._metadata.get(job_id)
            return dict(metadata) if metadata is not None else None

    def clear(self, job_id: str) -> bool:
        with self._lock:
            plan = self._plans.pop(job_id, None)
            self._metadata.pop(job_id, None)
            return plan is not None

    def size(self) -> int:
        with self._lock:
            return len(self._plans)
