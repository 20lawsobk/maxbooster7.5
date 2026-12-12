"""Closed-loop awareness curriculum, frozen holdout and promotion gate.

The MaxCore operational learner follows one loop:

    observe -> curate -> train -> measure -> promote -> serve

Awareness supplies a *numerical* profile only: per-domain coverage, source
diversity and normalized scores. Source-authored text never enters the
training corpus. The profile falls back to the last valid profile and then to
neutral weights, so a scanner or storage outage slows the loop but never
stops it.

A fixed share of the MaxCore-authored corpus is frozen as an evaluation set.
It is excluded from training and from tokenizer training. The candidate is
scored in bits per character, which is comparable across the per-run BPE
vocabularies. A candidate replaces the served champion only when it wins on
that frozen set. The certified release path is untouched.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

DOMAINS = ("music", "social", "advertising", "culture")
PROFILE_SCHEMA = 1
PROFILE_MAX_AGE_SECONDS = 3600
CURRICULUM_MIN_WEIGHT = 0.6
CURRICULUM_MAX_WEIGHT = 1.4
FULL_COVERAGE_RECORDS = 60
FULL_DIVERSITY_SOURCES = 3
DEFAULT_MIN_GAIN = 0.01


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def _fingerprint(text: str) -> str:
    normalized = " ".join(str(text or "").split()).casefold()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _state_root() -> Path:
    # Imported here so this module stays importable without torch or the
    # trainer module while the state directory has one owner.
    from ai_model.training.fast_awareness_train import state_root

    return state_root()


def profile_path() -> Path:
    return _state_root() / "awareness_profile.json"


def _atomic_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, indent=2, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def neutral_profile(now: Optional[float] = None) -> dict:
    now = time.time() if now is None else float(now)
    return {
        "schema": PROFILE_SCHEMA,
        "source": "neutral",
        "stale": False,
        "snapshot_id": None,
        "collected_at": None,
        "age_seconds": None,
        "domains": {
            domain: {
                "records": 0,
                "sources": 0,
                "mean_score": 0.0,
                "top_score": 0.0,
                "metrics": {},
                "observed_at": None,
            }
            for domain in DOMAINS
        },
        "totals": {"records": 0, "sources": 0},
        "stored_at": now,
    }


def aggregate_profile(
    document: dict,
    *,
    now: Optional[float] = None,
    source: str = "live",
    stale: bool = False,
) -> dict:
    """Reduce a snapshot to per-domain numbers, never source text."""
    now = time.time() if now is None else float(now)
    profile = neutral_profile(now)
    profile.update(
        source=source,
        stale=bool(stale),
        snapshot_id=document.get("id"),
        collected_at=document.get("created_at"),
    )
    rows_by_domain = document.get("domains")
    if not isinstance(rows_by_domain, dict):
        return profile
    sources: set[str] = set()
    total = 0
    for domain in DOMAINS:
        rows = rows_by_domain.get(domain)
        if not isinstance(rows, list):
            continue
        scores: list[float] = []
        metrics: dict[str, int] = {}
        observed: list[float] = []
        domain_sources: set[str] = set()
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                score = float(row.get("score"))
            except (TypeError, ValueError):
                score = None
            if score is not None and math.isfinite(score):
                scores.append(_clamp(score, 0.0, 1.0))
            metric = row.get("metric")
            if isinstance(metric, str) and metric:
                metrics[metric] = metrics.get(metric, 0) + 1
            try:
                observed_at = float(row.get("observed_at"))
            except (TypeError, ValueError):
                observed_at = None
            if observed_at is not None and math.isfinite(observed_at):
                observed.append(observed_at)
            if isinstance(row.get("source"), str) and row["source"]:
                domain_sources.add(row["source"])
        if not rows:
            continue
        total += len(rows)
        sources.update(domain_sources)
        profile["domains"][domain] = {
            "records": len(rows),
            "sources": len(domain_sources),
            "mean_score": round(sum(scores) / len(scores), 6) if scores else 0.0,
            "top_score": round(max(scores), 6) if scores else 0.0,
            "metrics": dict(sorted(metrics.items(), key=lambda pair: (-pair[1], pair[0]))[:12]),
            "observed_at": max(observed) if observed else None,
        }
    profile["totals"] = {"records": total, "sources": len(sources)}
    if isinstance(profile["collected_at"], (int, float)):
        profile["age_seconds"] = max(0.0, now - float(profile["collected_at"]))
    return profile


def _read_cached_profile(now: float) -> Optional[dict]:
    try:
        path = profile_path()
        if path.is_symlink() or not path.is_file():
            return None
        document = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(document, dict) or document.get("schema") != PROFILE_SCHEMA:
            return None
        domains = document.get("domains")
        if not isinstance(domains, dict):
            return None
        if any(not isinstance(domains.get(domain), dict) for domain in DOMAINS):
            return None
        cached = dict(document)
        cached["source"] = "cached"
        collected = cached.get("collected_at")
        age = max(0.0, now - float(collected)) if isinstance(collected, (int, float)) else None
        cached["age_seconds"] = age
        cached["stale"] = age is None or age > PROFILE_MAX_AGE_SECONDS
        return cached
    except Exception:
        return None


def save_profile(profile: dict) -> None:
    """Persist the last valid profile. A write failure never stops training."""
    try:
        stored = {key: value for key, value in profile.items() if key not in {"source", "stale", "age_seconds"}}
        stored["schema"] = PROFILE_SCHEMA
        _atomic_json(profile_path(), stored)
    except Exception as exc:
        print(f"[Awareness Curriculum] profile persist failed: {exc}", flush=True)


def read_profile(
    engine: Any = None,
    *,
    now: Optional[float] = None,
    persist: bool = True,
) -> dict:
    """Read awareness as numbers, with a last-known-good and neutral fallback."""
    now = time.time() if now is None else float(now)
    try:
        if engine is None:
            from ai_model.awareness import get_engine

            engine = get_engine()
        snapshot = engine.current_snapshot()
        if snapshot is not None:
            document = snapshot.to_dict() if hasattr(snapshot, "to_dict") else {}
            profile = aggregate_profile(document, now=now, source="live")
            if profile["totals"]["records"] > 0:
                if persist:
                    save_profile(profile)
                return profile
    except Exception:
        pass
    cached = _read_cached_profile(now)
    if cached is not None:
        return cached
    return neutral_profile(now)


def domain_weights(profile: dict) -> dict:
    """Turn the profile into gentle per-domain training-budget weights.

    Awareness scores are normalized inside each source, so comparing them
    across sources would be invalid. The weight uses only objective counts:
    how many fresh observations a domain has, and how many independent
    sources reported them. A domain with no fresh signal stays neutral.
    """
    weights = {}
    stale = bool(profile.get("stale"))
    for domain in DOMAINS:
        stats = (profile.get("domains") or {}).get(domain) or {}
        records = max(0, int(stats.get("records") or 0))
        sources = max(0, int(stats.get("sources") or 0))
        if records <= 0:
            weights[domain] = 1.0
            continue
        coverage = min(1.0, records / FULL_COVERAGE_RECORDS)
        diversity = min(1.0, sources / FULL_DIVERSITY_SOURCES)
        weight = 1.0 + 0.25 * coverage + 0.10 * diversity
        if stale:
            weight = 1.0 + (weight - 1.0) * 0.5
        weights[domain] = round(
            _clamp(weight, CURRICULUM_MIN_WEIGHT, CURRICULUM_MAX_WEIGHT), 6
        )
    return weights


def classify_item(item: Any) -> str:
    """Map one MaxCore-authored corpus record to an awareness domain."""
    if not isinstance(item, dict):
        return "culture"
    if item.get("product"):
        return "advertising"
    goal = str(item.get("goal") or "").strip().lower()
    if goal in {"sales", "conversions", "purchase", "advertising", "ads"}:
        return "advertising"
    if any(item.get(key) for key in ("platform", "platforms", "hook", "cta", "hashtags", "audience")):
        return "social"
    if any(item.get(key) for key in ("genre", "bpm", "key", "beat_description", "lyric_hook")):
        return "music"
    if any(item.get(key) for key in ("title", "tone", "strategy", "release_days_out")):
        return "music"
    return "culture"


def split_holdout(
    items: list[dict],
    *,
    ratio: float = 0.15,
    min_size: int = 8,
) -> tuple[list[dict], list[dict]]:
    """Freeze a deterministic evaluation share of the authored corpus.

    Selection depends only on the normalized text, so every cycle and every
    restart sees the same holdout. Records are never duplicated across the
    two sides.
    """
    if len(items) < 64:
        return list(items), []
    ordered = sorted(items, key=lambda item: _fingerprint(item.get("text", "")))
    size = max(int(min_size), int(round(len(ordered) * _clamp(ratio, 0.05, 0.35))))
    size = min(size, len(ordered) // 3)
    holdout = ordered[:size]
    reserved = {_fingerprint(item.get("text", "")) for item in holdout}
    train = [item for item in ordered if _fingerprint(item.get("text", "")) not in reserved]
    if not train:
        return list(items), []
    return train, holdout


def select_curriculum(
    items: list[dict],
    weights: dict,
    max_records: int,
) -> tuple[list[dict], dict]:
    """Allocate the fixed training budget by awareness domain weight.

    Records are selected, never duplicated. A domain that awareness ranks
    higher receives a larger share of the budget; unused quota from a small
    domain flows to the other domains.
    """
    budget = max(1, int(max_records))
    groups: dict[str, list[dict]] = {domain: [] for domain in DOMAINS}
    for item in items:
        domain = classify_item(item)
        groups[domain].append({**item, "domain": domain})
    for domain in groups:
        groups[domain].sort(key=lambda item: _fingerprint(item.get("text", "")))
    present = [domain for domain in DOMAINS if groups[domain]]
    total_weight = sum(max(0.0, float(weights.get(domain, 1.0))) for domain in present) or 1.0
    chosen: list[dict] = []
    cursor = {domain: 0 for domain in DOMAINS}
    for domain in present:
        share = max(0.0, float(weights.get(domain, 1.0))) / total_weight
        quota = int(budget * share)
        take = groups[domain][:quota]
        chosen.extend(take)
        cursor[domain] = len(take)
    # Fill leftover budget in weight order, then round-robin so one large
    # domain cannot take everything.
    priority = sorted(present, key=lambda domain: (-float(weights.get(domain, 1.0)), domain))
    for domain in priority:
        while len(chosen) < budget and cursor[domain] < len(groups[domain]):
            chosen.append(groups[domain][cursor[domain]])
            cursor[domain] += 1
    while len(chosen) < budget:
        progressed = False
        for domain in priority:
            if len(chosen) >= budget:
                break
            if cursor[domain] < len(groups[domain]):
                chosen.append(groups[domain][cursor[domain]])
                cursor[domain] += 1
                progressed = True
        if not progressed:
            break
    chosen.sort(key=lambda item: _fingerprint(item.get("text", "")))
    counts = {domain: 0 for domain in DOMAINS}
    for item in chosen:
        counts[item["domain"]] += 1
    stats = {
        "policy": "awareness-domain-budget-v1",
        "budget": budget,
        "requested": budget,
        "selected": len(chosen),
        "weights": {domain: round(float(weights.get(domain, 1.0)), 6) for domain in DOMAINS},
        "counts": counts,
        "available": {domain: len(groups[domain]) for domain in DOMAINS},
    }
    return chosen, stats


def decide_promotion(
    candidate_bpc: Optional[float],
    champion_bpc: Optional[float],
    *,
    min_gain: float = DEFAULT_MIN_GAIN,
) -> dict:
    """Promote only a measured improvement on the frozen holdout."""
    min_gain = _clamp(float(min_gain), 0.0, 0.5)
    candidate = None
    if isinstance(candidate_bpc, (int, float)) and math.isfinite(float(candidate_bpc)):
        candidate = float(candidate_bpc)
    champion = None
    if isinstance(champion_bpc, (int, float)) and math.isfinite(float(champion_bpc)):
        champion = float(champion_bpc)
    if candidate is None:
        # With nothing served, a completed operational checkpoint is still a
        # better bootstrap than no model. Once a champion exists, an
        # unmeasured candidate can never replace it.
        bootstrap = champion is None
        return {
            "promote": bootstrap,
            "reason": (
                "bootstrap_without_measurement"
                if bootstrap
                else "candidate_unmeasured"
            ),
            "candidate_bits_per_character": None,
            "champion_bits_per_character": champion,
            "required": None,
            "min_gain": min_gain,
        }
    if champion is None:
        return {
            "promote": True,
            "reason": "no_incumbent_measurement",
            "candidate_bits_per_character": candidate,
            "champion_bits_per_character": None,
            "required": None,
            "min_gain": min_gain,
        }
    required = champion * (1.0 - min_gain)
    promote = candidate < required
    return {
        "promote": promote,
        "reason": "improved_on_frozen_holdout" if promote else "no_holdout_improvement",
        "candidate_bits_per_character": candidate,
        "champion_bits_per_character": champion,
        "required": round(required, 9),
        "min_gain": min_gain,
    }


def measure_holdout(model, tokenizer, texts: list[str], max_len: int) -> dict:
    """Score a model in bits per character on the frozen holdout.

    Bits per character is independent of the tokenizer, so a candidate and an
    older champion trained with a different BPE vocabulary stay comparable.
    """
    import torch
    import torch.nn.functional as F

    pad_id = tokenizer.token_to_id("<PAD>")
    bos_id = tokenizer.token_to_id("<BOS>")
    eos_id = tokenizer.token_to_id("<EOS>")
    total_nll = 0.0
    scored_tokens = 0
    characters = 0
    records = 0
    if not texts:
        return {
            "records": 0,
            "tokens": 0,
            "characters": 0,
            "negative_log_likelihood": 0.0,
            "bits_per_character": None,
        }
    model.eval()
    with torch.no_grad():
        for text in texts:
            encoded = tokenizer.encode(str(text))
            ids = [bos_id] + list(getattr(encoded, "ids", encoded)) + [eos_id]
            ids = ids[: int(max_len)]
            if len(ids) < 2:
                continue
            inputs = torch.tensor([ids[:-1]], dtype=torch.long)
            labels = torch.tensor([ids[1:]], dtype=torch.long)
            logits = model(inputs)
            loss = F.cross_entropy(
                logits.view(-1, logits.size(-1)),
                labels.view(-1),
                ignore_index=pad_id,
                reduction="sum",
            )
            value = float(loss)
            if not math.isfinite(value):
                raise ValueError("Holdout measurement produced a non-finite loss")
            total_nll += value
            scored_tokens += int((labels != pad_id).sum())
            characters += len(str(text))
            records += 1
    if characters <= 0 or scored_tokens <= 0:
        raise ValueError("Holdout measurement scored no characters")
    return {
        "records": records,
        "tokens": scored_tokens,
        "characters": characters,
        "negative_log_likelihood": round(total_nll, 6),
        "bits_per_character": round(total_nll / characters / math.log(2), 9),
    }
