"""MaxCore's creative model: one trained model for text, pictures, music and film.

``core/`` holds the model itself (its numbers, its lessons, its own trainer).
``node/`` turns MaxCore's requests into finished work. The files here connect it:

* ``engine``   keeps the processes that run the model alive and answers requests
* ``model``    sits in the serving slot where MaxCore expects a trained model
* ``media``    gives the picture, music and video renderers something to show
* ``training`` lets MaxCore's training loop teach the model and swap versions

Nothing is used until the server has installed the model with ``install``.
"""
from __future__ import annotations

import os
from pathlib import Path
import threading
from typing import Optional

SHIPPED = Path(__file__).resolve().parent / "core" / "model" / "model.json"
ACTIVE_FILE = "MAXCORE_STUDIO_ACTIVE_FILE"
_lock = threading.Lock()
_active: Optional[Path] = None


def wanted() -> bool:
    """The model serves unless an operator switched it off."""
    return os.environ.get("MAXCORE_STUDIO", "on").strip().lower() not in {"0", "off", "false", "no"}


def install(path) -> Path:
    """Use this version from now on, here and in the render processes started from here."""
    global _active
    file = Path(path).resolve()
    if not file.is_file():
        raise FileNotFoundError(f"Creative model file is missing: {file}")
    with _lock:
        _active = file
        os.environ[ACTIVE_FILE] = str(file)
    return file


def uninstall() -> None:
    global _active
    with _lock:
        _active = None
        os.environ.pop(ACTIVE_FILE, None)


def active() -> Optional[Path]:
    """The version in use. A render process inherits it from the server that started it."""
    if _active is not None:
        return _active
    inherited = os.environ.get(ACTIVE_FILE)
    if inherited and wanted():
        file = Path(inherited)
        if file.is_file():
            return file
    return None
