#!/usr/bin/env python3
"""Run the MaxCore numeric load case with a disposable in-memory cache."""
from __future__ import annotations

import runpy
import sys
import threading
import time
from pathlib import Path


class InMemoryStorage:
    """Minimal Redis-shaped store used only by the isolated load benchmark."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._values: dict[str, tuple[object, float | None]] = {}

    def get(self, key: str):
        now = time.time()
        with self._lock:
            stored = self._values.get(key)
            if stored is None:
                return None
            value, expires_at = stored
            if expires_at is not None and expires_at <= now:
                self._values.pop(key, None)
                return None
            return value

    def set(self, key: str, value, ex: int | None = None) -> bool:
        expires_at = time.time() + ex if ex else None
        with self._lock:
            self._values[key] = (value, expires_at)
        return True

    def delete(self, *keys: str) -> int:
        with self._lock:
            return sum(self._values.pop(key, None) is not None for key in keys)


def main(argv: list[str]) -> None:
    if len(argv) != 2:
        raise SystemExit("Usage: engine_load_isolated.py <benchmark.py>")

    benchmark = Path(argv[1]).resolve()
    server_root = benchmark.parents[3]
    sys.path.insert(0, str(server_root))

    import storage_client

    storage = InMemoryStorage()
    storage_client.get_storage = lambda: storage

    sys.argv = [str(benchmark)]
    runpy.run_path(str(benchmark), run_name="__main__")


if __name__ == "__main__":
    main(sys.argv)
