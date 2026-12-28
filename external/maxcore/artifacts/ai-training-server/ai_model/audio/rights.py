"""Usage rights for the stored song pool.

A song in the pool can become the soundtrack of a customer's promotional video
without anyone choosing it. That is commercial use, inside a new work, on a post
that carries no credit line. Only recordings that allow all of that may be used:

* the owner's own generated renders, unless they were made from a song that is
  not cleared itself;
* recordings dedicated to the public domain or released under CC0.

Attribution, share-alike, non-commercial and no-derivatives licences all put a
condition on the customer that nobody here can promise to meet, so those songs
are never served. An unknown licence is treated the same way. When nothing is
cleared, the renderer composes its own music.
"""

from __future__ import annotations

import re
from typing import Any, Callable, Optional

_NO_CONDITIONS = re.compile(
    r"^(?:cc[\s_-]*0(?:[\s_-]*1\.0)?(?:[\s_-]*universal)?|cc[\s_-]*zero|"
    r"public[\s_-]*domain(?:[\s_-]*mark)?(?:[\s_-]*1\.0)?|pdm(?:[\s_-]*1\.0)?)$",
    re.IGNORECASE,
)
_YES = {"yes", "true", "1"}
_NO = {"no", "false", "0"}
_MAX_LINEAGE = 8


def _flag(value: Any) -> Optional[bool]:
    text = str(value).strip().casefold() if value is not None else ""
    if text in _YES:
        return True
    if text in _NO:
        return False
    return None


def licence_has_no_conditions(licence: Any) -> bool:
    return isinstance(licence, str) and bool(_NO_CONDITIONS.match(licence.strip()))


def dataset_row_is_cleared(row: dict[str, Any]) -> bool:
    """Free Music Archive rows carry four explicit permission flags.

    All four must be stated. The licence column is only a class number there, so
    it proves nothing by itself.
    """
    flags = (
        _flag(row.get("allow_commercial_use")),
        _flag(row.get("allow_derivatives")),
        _flag(row.get("require_attribution")),
        _flag(row.get("require_share_alike")),
    )
    if None in flags:
        return licence_has_no_conditions(row.get("license"))
    return flags == (True, True, False, False)


def sample_is_cleared(sample: Any, parent: Callable[[int], Any], depth: int = 0) -> bool:
    """Decide for one stored sample; ``parent`` loads the song it was made from."""
    if not isinstance(sample, dict) or depth > _MAX_LINEAGE:
        return False
    if sample.get("source") == "flywheel":
        origin = sample.get("derived_from")
        if origin is None:
            return True
        try:
            return sample_is_cleared(parent(int(origin)), parent, depth + 1)
        except (TypeError, ValueError):
            return False
    rights = sample.get("rights")
    if isinstance(rights, dict):
        return dataset_row_is_cleared({**rights, "license": sample.get("license")})
    # Bundled example clips carry hand-typed licence notes that were never checked
    # against the recording, so only a real dataset row may clear itself by name.
    if str(sample.get("source") or "").startswith("librosa"):
        return False
    return licence_has_no_conditions(sample.get("license"))


def cleared_entries(index: Any) -> list[dict[str, Any]]:
    """Pool entries that may be heard in customer work."""
    return [entry for entry in (index or [])
            if isinstance(entry, dict) and entry.get("cleared") is True]
