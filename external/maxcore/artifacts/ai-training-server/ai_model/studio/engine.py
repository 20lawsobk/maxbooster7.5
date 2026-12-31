"""Processes that run the creative model, and the short conversation with them.

Each process answers one request at a time over its own pipe: no port, no key.
A process that fails, hangs or dies is replaced, and the caller hears about it
at once, so MaxCore can use its older way of making the thing.
"""
from __future__ import annotations

import atexit
import json
import logging
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any, Optional

logger = logging.getLogger("maxcore.studio")
BRIDGE = Path(__file__).resolve().parent / "node" / "bridge.mjs"
# Work that takes seconds. One process always stays free for texts.
HEAVY = {"picture", "shot", "film", "song", "voice", "exam", "project", "voice_from"}
IDLE_SECONDS = 300.0
MAX_ANSWER = 4 * 1024 * 1024


class StudioUnavailable(RuntimeError):
    """The model could not do this now. The caller falls back to its older way."""


class NotCopy(StudioUnavailable):
    """The request wants an answer or a task done, not a text to post."""


def node_binary() -> Optional[str]:
    configured = os.environ.get("MAXCORE_NODE_BIN", "").strip()
    if configured and os.access(configured, os.X_OK):
        return configured
    return shutil.which("node")


def _cores() -> int:
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except AttributeError:
        return max(1, os.cpu_count() or 1)


def _voice_cache() -> str:
    """Where a voice's recordings lie unpacked (about 170 MB each), outside the program's own folder."""
    try:
        from .training import state_directory
        return str(state_directory() / "voices")
    except (OSError, ValueError):
        return str(Path(tempfile.gettempdir()) / "studio-voices")


class _Process:
    def __init__(self):
        node = node_binary()
        if not node:
            raise StudioUnavailable("Node.js is not available for the creative model")
        # Its messages go to a file, so a full pipe can never stop it.
        self.errors = tempfile.TemporaryFile()
        env = {k: v for k, v in os.environ.items()
               if k in {"PATH", "HOME", "LANG", "LD_LIBRARY_PATH", "TMPDIR", "TZ"}}
        # A photograph is taken on as many cores as this server may use, not on all that the machine has.
        env["STUDIO_PHOTO_CORES"] = str(min(16, _cores()))
        env["STUDIO_CACHE"] = _voice_cache()
        # Photographs of a film are kept (the newest 120), so that a change to it does not take them again.
        env.setdefault("STUDIO_SHOTS", str(Path(_voice_cache()).parent / "shots"))
        # The chapters of long films are kept here: a film that was stopped goes on, a change makes one chapter again.
        env.setdefault("STUDIO_LONG", str(Path(_voice_cache()).parent / "long"))
        supply = os.environ.get("MAXCORE_CAMERA_SUPPLY_DIR", "").strip()
        if supply:
            env["STUDIO_SUPPLY_DIR"] = supply
        self.child = subprocess.Popen(
            [node, "--max-old-space-size=1024", str(BRIDGE)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=self.errors, env=env)
        os.set_blocking(self.child.stdout.fileno(), False)
        self.waiting = selectors.DefaultSelector()
        self.waiting.register(self.child.stdout, selectors.EVENT_READ)
        self.count, self.rest, self.used = 0, b"", time.monotonic()

    def alive(self) -> bool:
        return self.child.poll() is None

    def ask(self, message: dict, deadline: float) -> dict:
        self.count += 1
        line = json.dumps({**message, "id": self.count}).encode() + b"\n"
        try:
            self.child.stdin.write(line)
            self.child.stdin.flush()
        except (BrokenPipeError, OSError, ValueError) as exc:
            raise StudioUnavailable("The creative model's process ended") from exc
        while True:
            head, found, tail = self.rest.partition(b"\n")
            if found:
                self.rest = tail
                answer = json.loads(head)
                if answer.get("id") == self.count:
                    return answer
                continue
            left = deadline - time.monotonic()
            if left <= 0:
                raise StudioUnavailable("The creative model took too long")
            if not self.waiting.select(min(left, 1.0)):
                continue
            chunk = self.child.stdout.read()
            if chunk == b"":
                raise StudioUnavailable(f"The creative model's process ended: {self.last_words()}")
            self.rest += chunk or b""
            if len(self.rest) > MAX_ANSWER:
                raise StudioUnavailable("The creative model's answer is too large")

    def last_words(self) -> str:
        try:
            self.errors.seek(0, os.SEEK_END)
            self.errors.seek(max(0, self.errors.tell() - 400))
            return self.errors.read().decode("utf-8", "replace").strip() or "no message"
        except OSError:
            return "no message"

    def close(self) -> None:
        for step in (lambda: self.child.stdin.close(), self.child.kill, lambda: self.child.wait(5),
                     self.waiting.close, self.child.stdout.close, self.errors.close):
            try:
                step()
            except (OSError, ValueError, subprocess.TimeoutExpired):
                pass


class Engine:
    """As many processes as the machine can use, started when they are needed."""

    def __init__(self, size: Optional[int] = None):
        configured = os.environ.get("MAXCORE_STUDIO_PROCESSES", "").strip()
        self.size = max(2, size or (int(configured) if configured.isdigit() else 0) or _cores() // 2)
        self._free: list[_Process] = []
        self._out = self._heavy = 0
        self._ready = threading.Condition()
        self._closed = False
        self._pause_until = 0.0
        self._failed_starts = 0
        self._counts = {"answered": 0, "failed": 0, "restarted": 0, "busy": 0}

    def _borrow(self, heavy: bool, deadline: float) -> _Process:
        with self._ready:
            while True:
                if self._closed:
                    raise StudioUnavailable("The creative model is shutting down")
                room = self._out < self.size and (not heavy or self._heavy < self.size - 1)
                if room:
                    self._out += 1
                    self._heavy += heavy
                    process = self._free.pop() if self._free else None
                    break
                left = deadline - time.monotonic()
                if left <= 0:
                    self._counts["busy"] += 1
                    raise StudioUnavailable("All of the creative model's processes are busy")
                self._ready.wait(left)
        if process is not None and process.alive():
            return process
        if process is not None:
            process.close()
        try:
            if time.monotonic() < self._pause_until:
                raise StudioUnavailable("The creative model is restarting")
            return _Process()
        except Exception as exc:
            self._return(None, heavy)
            self._note_start(False)
            if isinstance(exc, StudioUnavailable):
                raise
            raise StudioUnavailable(f"The creative model could not start: {type(exc).__name__}") from exc

    def _note_start(self, worked: bool) -> None:
        with self._ready:
            self._failed_starts = 0 if worked else self._failed_starts + 1
            if self._failed_starts >= 3:
                # Do not start a broken program over and over; look again shortly.
                self._pause_until = time.monotonic() + min(60.0, 2.0 ** self._failed_starts)

    def _return(self, process: Optional[_Process], heavy: bool) -> None:
        retire = []
        with self._ready:
            self._out -= 1
            self._heavy -= heavy
            now = time.monotonic()
            if process is not None:
                process.used = now
                self._free.append(process)
            if self._closed:
                retire, self._free = self._free, []
            else:
                old = [p for p in self._free[:-1] if now - p.used > IDLE_SECONDS]
                retire, self._free = old, [p for p in self._free if p not in old]
            self._ready.notify()
        for item in retire:
            item.close()

    def ask(self, job: str, model: Path, *, timeout: float, patience: Optional[float] = None, **options: Any) -> dict:
        """One finished piece of work, or StudioUnavailable within ``timeout`` seconds."""
        heavy, start = job in HEAVY, time.monotonic()
        deadline = start + timeout
        process = self._borrow(heavy, min(deadline, start + (timeout if patience is None else patience)))
        keep = None
        try:
            answer = process.ask({"job": job, "model": str(model), **options}, deadline)
            keep = process
            self._note_start(True)
        except StudioUnavailable:
            self._note_start(False)
            raise
        except (ValueError, OSError) as exc:
            raise StudioUnavailable(f"The creative model's answer was unreadable: {type(exc).__name__}") from exc
        finally:
            if keep is None:
                process.close()
                with self._ready:
                    self._counts["failed"] += 1
                    self._counts["restarted"] += 1
            self._return(keep, heavy)
        with self._ready:
            self._counts["answered" if answer.get("ok") else "failed"] += 1
        if answer.get("ok"):
            return answer["result"]
        raise (NotCopy if answer.get("kind") == "not_copy" else StudioUnavailable)(answer.get("error") or "failed")

    def status(self) -> dict:
        with self._ready:
            return {"processes": self.size, "running": self._out + len(self._free), "working": self._out, **self._counts}

    def close(self) -> None:
        with self._ready:
            self._closed = True
            free, self._free = self._free, []
            self._ready.notify_all()
        for process in free:
            process.close()


_engine: Optional[Engine] = None
_engine_lock = threading.Lock()


def engine() -> Engine:
    global _engine
    with _engine_lock:
        if _engine is None or _engine._closed:
            _engine = Engine()
        return _engine


@atexit.register
def _close() -> None:
    if _engine is not None:
        _engine.close()


# A forked child must not share its parent's pipes.
if hasattr(os, "register_at_fork"):
    def _forget() -> None:
        global _engine, _engine_lock
        _engine, _engine_lock = None, threading.Lock()
    os.register_at_fork(after_in_child=_forget)
