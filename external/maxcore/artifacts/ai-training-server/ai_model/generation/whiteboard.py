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
        self._lock = threading.RLock()

    def retain(self, job_id: str, plan: object) -> None:
        if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job_id):
            raise ValueError("Invalid generation whiteboard job identifier")
        with self._lock:
            if job_id not in self._plans and len(self._plans) >= self._max_active:
                raise RuntimeError("Generation whiteboard capacity is full")
            self._plans[job_id] = plan

    def get(self, job_id: str):
        with self._lock:
            return self._plans.get(job_id)

    def clear(self, job_id: str) -> bool:
        with self._lock:
            return self._plans.pop(job_id, None) is not None

    def size(self) -> int:
        with self._lock:
            return len(self._plans)
