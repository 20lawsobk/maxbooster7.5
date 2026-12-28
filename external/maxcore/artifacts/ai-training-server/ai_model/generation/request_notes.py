"""What an answer had to do without, collected while one request is handled."""
from __future__ import annotations

from contextvars import ContextVar
import logging
from typing import Optional

request_notes: ContextVar[Optional[dict]] = ContextVar("maxcore_request_notes", default=None)


def note_history_unavailable(feature: str, exc: BaseException) -> None:
    """Continue without an account's stored results, and say so in the answer.

    Past results sharpen a suggestion; they are not needed to make one. A storage
    hiccup must not stop someone's post, and must not look like real learning
    either, so the response carries ``account_history: "unavailable"``.
    """
    notes = request_notes.get()
    if notes is not None:
        notes["account_history"] = "unavailable"
    logging.getLogger("maxcore.server").warning(
        "[History] unavailable for %s: %s", feature, type(exc).__name__)
