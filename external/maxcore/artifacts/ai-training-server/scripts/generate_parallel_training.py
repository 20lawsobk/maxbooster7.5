"""Generate parallel text/image/audio/video scripts for trainer data.

Examples
--------
    PYTHONPATH=. python scripts/generate_parallel_training.py \
        --idea "Midnight Drive" --platform tiktok --out training/generated/parallel.jsonl

    PYTHONPATH=. python scripts/generate_parallel_training.py \
        --briefs briefs.jsonl --out training/generated/parallel.jsonl --parallel 2
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from ai_model.generation.modalities import MEDIA_OUTPUT_MODALITIES, OUTPUT_MODALITIES
from ai_model.generation.parallel_script_engine import (
    ParallelScriptEngine,
    ScriptBundleRequest,
    export_training_jsonl,
)


def _load_briefs(path: str) -> list[dict]:
    source = Path(path)
    if source.is_symlink() or not source.is_file():
        raise SystemExit(f"briefs file not found: {source}")
    rows = []
    for line in source.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"invalid brief JSON: {exc}") from exc
        if not isinstance(row, dict):
            raise SystemExit("each brief must be a JSON object")
        rows.append(row)
    if not rows:
        raise SystemExit("briefs file has no records")
    return rows


def _request(row: dict, args) -> ScriptBundleRequest:
    idea = row.get("idea") or row.get("topic") or row.get("prompt") or args.idea
    if not idea:
        raise SystemExit("each brief needs idea, topic, or prompt")
    modalities = row.get("modalities")
    if args.media_only:
        source_modalities = OUTPUT_MODALITIES if modalities is None else modalities
        modalities = [m for m in source_modalities if m in MEDIA_OUTPUT_MODALITIES]
    return ScriptBundleRequest(
        idea=str(idea),
        platform=str(row.get("platform") or args.platform),
        goal=str(row.get("goal") or args.goal),
        tone=str(row.get("tone") or args.tone),
        genre=str(row.get("genre") or args.genre),
        target_audience=str(row.get("target_audience") or args.target_audience),
        bpm=row.get("bpm") or args.bpm,
        key=str(row.get("key") or args.key),
        awareness=str(row.get("awareness") or ""),
        modalities=tuple(OUTPUT_MODALITIES if modalities is None else modalities),
        duration_seconds=float(row.get("duration_seconds") or args.duration),
        aspect_ratio=str(row.get("aspect_ratio") or ""),
        max_workers=int(args.workers),
        timeout_seconds=float(args.timeout),
        retries=1,
        seed=int(row.get("seed") or 0),
    )


def _build_engine(args):
    text_runner = None
    visual_runner = None
    if not args.media_only:
        try:
            from ai_model.generation.live_serving import LiveServingModel
            from ai_model.agents.script_agent import ScriptAgent
            from ai_model.agents.visual_spec_agent import VisualSpecAgent

            model = LiveServingModel()
            script_agent = ScriptAgent(model)
            visual_agent = VisualSpecAgent(model)
            text_runner = script_agent.run
            visual_runner = visual_agent.run
        except Exception as exc:  # noqa: BLE001 - media scripts still work
            print(f"[parallel-scripts] text model unavailable: {exc}", file=sys.stderr)
    return ParallelScriptEngine(
        text_runner=text_runner,
        visual_runner=visual_runner,
        cache_ttl_seconds=0,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--briefs", help="JSONL file with one brief per line")
    parser.add_argument("--idea", help="single brief idea when --briefs is omitted")
    parser.add_argument("--platform", default="instagram")
    parser.add_argument("--goal", default="engagement")
    parser.add_argument("--tone", default="authentic")
    parser.add_argument("--genre", default="")
    parser.add_argument("--target-audience", default="")
    parser.add_argument("--bpm", type=float, default=None)
    parser.add_argument("--key", default="")
    parser.add_argument("--duration", type=float, default=15.0)
    parser.add_argument("--out", required=True, help="output trainer JSONL")
    parser.add_argument("--parallel", type=int, default=2, help="briefs in flight")
    parser.add_argument("--workers", type=int, default=4, help="media workers per brief")
    parser.add_argument("--timeout", type=float, default=30.0)
    parser.add_argument("--media-only", action="store_true")
    args = parser.parse_args()

    rows = _load_briefs(args.briefs) if args.briefs else [{}]
    if not args.briefs and not args.idea:
        raise SystemExit("--idea or --briefs is required")
    requests = [_request(row, args) for row in rows]
    engine = _build_engine(args)
    results = engine.run_batch(requests, max_parallel=args.parallel)

    bundles = []
    for result in results:
        if isinstance(result, Exception):
            print(f"[parallel-scripts] failed: {result}", file=sys.stderr)
            continue
        bundles.append(result)
        print(
            f"[parallel-scripts] {result.bundle_id} {result.status} "
            f"{result.elapsed_ms:.0f}ms",
            file=sys.stderr,
        )
    count = export_training_jsonl(bundles, args.out)
    print(json.dumps({
        "bundles": len(bundles),
        "records": count,
        "output": args.out,
        "engine": engine.status(),
    }, indent=2))
    return 0 if bundles else 1


if __name__ == "__main__":
    raise SystemExit(main())
