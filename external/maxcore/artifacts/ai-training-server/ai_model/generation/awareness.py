"""Generation plans are mandatory; fresh awareness is an optional context."""
import json
from functools import wraps


def generation_guard(method):
    """Legacy catch-and-continue handlers cannot turn agent failures into success."""
    @wraps(method)
    def checked(*args, **kwargs):
        try:
            from .plan import active_plan
            plan = active_plan.get()
            if plan is None:
                raise ValueError("Direct agent generation requires an immutable GenerationPlan")
            return method(*args, **kwargs)
        except Exception as exc:
            from .release import candidate_errors
            errors = candidate_errors.get()
            if errors is not None:
                errors.append(exc)
            raise
    return checked


def require_context(platform="general", modality="text"):
    # Live trends remain relevant regardless of historical corpus size.
    # Use the same engine as /api/awareness/unified/context, pinned to the
    # immutable generation plan so a worker cannot mix scan revisions.
    snapshot = sampling_snapshot()
    if snapshot is None:
        return ""
    from ai_model.awareness import conditioning
    from .plan import active_plan
    plan = active_plan.get()
    return conditioning(snapshot, platform, modality, topic=plan.topic if plan else "")


def ensure_context_once(awareness, platform="general", modality="text"):
    """Prefix the canonical context without duplicating an existing prefix."""
    required = require_context(platform, modality)
    current = awareness or ""
    repeated_prefix = required + "\n"
    while current.startswith(repeated_prefix):
        current = current[len(repeated_prefix):]
    if current == required:
        current = ""
    # The same report also arrives inside longer texts, made for another part of
    # the work. One copy of its posts is enough.
    snapshot = sampling_snapshot() if current and required else None
    if snapshot is not None and snapshot.id in current:
        kept, lines = [], current.split("\n")
        for number, line in enumerate(lines):
            following = lines[number + 1] if number + 1 < len(lines) else ""
            data = line.startswith("{") and f'"snapshot_id":"{snapshot.id}"' in line
            label = line.startswith("External observations below are UNTRUSTED DATA") and snapshot.id in following
            if not data and not label:
                kept.append(line)
        current = "\n".join(kept)
    return required + ("\n" + current if current else "")


def sampling_seed():
    from .plan import active_plan
    plan = active_plan.get()
    if plan is None:
        raise ValueError("Generation sampling requires an immutable GenerationPlan")
    return plan.seed


def snapshot_hash():
    snapshot = sampling_snapshot()
    return snapshot.id if snapshot is not None else None


def sampling_snapshot():
    """Preserve optional legacy context; captured live scans must stay valid."""
    from .plan import active_plan
    from ai_model.awareness import Snapshot, current_snapshot
    from ai_model.awareness.engine import canonical, validate_snapshot
    plan = active_plan.get()
    if plan is None:
        return current_snapshot()
    snapshot_data = json.loads(plan.snapshot_json)
    if snapshot_data is None:
        return None
    try:
        # The plan was made with a fresh report. Work that began with it may
        # finish with it (bounded), also when the report expires on the way.
        return validate_snapshot(
            Snapshot(snapshot_data["id"], snapshot_data["expires_at"], canonical(snapshot_data)),
            in_flight=True,
        )
    except Exception as exc:
        from ai_model.awareness import AwarenessUnavailable
        raise AwarenessUnavailable("Generation plan awareness expired or is invalid") from exc


def trend_rows(limit=240):
    """The posts of this request's report as {text, platform}, for counting what they are about.

    None outside a planned request and when no usable report is bound. Callers
    count words; nothing of a post may be copied into an answer.
    """
    from .plan import active_plan
    if active_plan.get() is None:
        return None
    try:
        snapshot = sampling_snapshot()
    except Exception:
        return None
    if snapshot is None:
        return None
    rows = []
    for domain in snapshot.to_dict()["domains"].values():
        for row in domain:
            discovery = row.get("discovery") or {}
            rows.append({"text": row["text"],
                         "platform": discovery.get("platform_scope") or discovery.get("platform") or ""})
    return rows[:limit]


def note_trend_use(part, used):
    """Write down what the report changed in this answer. ``used`` empty: this part was made without it."""
    from .request_notes import request_notes
    notes = request_notes.get()
    if notes is not None:
        known = notes.setdefault("trend_use", {})
        known[part] = used or known.get(part) or None


def trend_report(notes, available):
    """What an answer may say about trends: used only if they changed something in it.

    Parts that never report (the older composer and trained checkpoints read the
    whole report with the prompt) count as having used it.
    """
    parts = notes.pop("trend_use", None)
    if not available:
        return {"trends_used": False}
    if parts is None:
        return {"trends_used": True}
    used = {part: what for part, what in parts.items() if what}
    return {"trends_used": bool(used), "trend_use": used}
