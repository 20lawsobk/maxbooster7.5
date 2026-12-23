"""Train a rights-gated, unreleased MaxCore custom language-model candidate."""
import argparse
import hashlib
import json
import time

from ai_model.training.candidate_corpus import validate_custom_candidate_records
from ai_model.training.candidate_manifest_train import read_pinned, train_from_manifest


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def _internal_bundle(records, holdout):
    if (holdout.get("source") != "separate-synthetic-holdout-v1"
            or type(holdout.get("cycle")) is not int
            or not 1 <= holdout["cycle"] <= 2**31 - 1):
        raise ValueError("Signed owner/simulation runs require a frozen cycle-bound synthetic holdout")
    by_hash = {}
    for record in records:
        by_hash.setdefault(record["internal_provenance"]["text_sha256"], record)
    unique_records = list(by_hash.values())
    identity = {
        "schema": 1,
        "cycle": holdout["cycle"],
        "records": sorted(by_hash),
        "holdout_ids": [case.get("id") for case in holdout.get("cases", [])],
    }
    return {
        "schema": 1,
        "source_type": "maxcore_internal_owner_and_simulation",
        "id": hashlib.sha256(_canonical(identity).encode()).hexdigest(),
        "collected_at": time.time(),
        "sources": sorted({record["internal_provenance"]["grant"] for record in unique_records}),
        "domains": ["music"],
        "records": unique_records,
        "holdout": holdout,
    }


def train_custom_candidate(
    corpus,
    corpus_sha256,
    holdout,
    holdout_sha256,
    run_id=None,
    *,
    steps=4,
    seed=1729,
    lr=0.0003,
    worker_timeout=120,
    context_bytes=1024,
    width=256,
    layers=6,
    heads=8,
    expansion=4,
):
    """Train a bounded transformer; admission, hashes and holdouts are mandatory."""
    if not holdout or not holdout_sha256:
        raise ValueError("A pinned frozen holdout is required for custom candidate runs")
    data = read_pinned(corpus, corpus_sha256)
    records = data.get("records")
    if data.get("schema") != 1 or not isinstance(records, list) or not records:
        raise ValueError("Custom candidates require a schema-1 corpus with records")
    data_policy = validate_custom_candidate_records(records)
    config = {
        "width": width,
        "layers": layers,
        "heads": heads,
        "expansion": expansion,
    }
    if data_policy == "authored-smoke-only":
        if not run_id:
            raise ValueError("A unique run ID is required for isolated smoke candidates")
        return train_from_manifest(
            corpus,
            corpus_sha256,
            holdout,
            holdout_sha256,
            run_id,
            steps=steps,
            seed=seed,
            lr=lr,
            manual_backward=True,
            context_tokens=context_bytes,
            architecture="custom-content",
            model_config=config,
        )
    if run_id is not None:
        raise ValueError("The internal admission manager assigns signed candidate run IDs")
    frozen_holdout = read_pinned(holdout, holdout_sha256)
    bundle = _internal_bundle(records, frozen_holdout)
    from ai_model.training.live_learning import eligible_internal_bundle, execute
    eligible_internal_bundle(bundle)
    return execute(
        None,
        steps=steps,
        context_tokens=context_bytes,
        peak_content=False,
        model_config=config,
        worker_timeout=worker_timeout,
        internal_bundle=bundle,
        architecture="custom-content",
        seed=seed,
        learning_rate=lr,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", required=True)
    parser.add_argument("--corpus-sha256", required=True)
    parser.add_argument("--holdout", required=True)
    parser.add_argument("--holdout-sha256", required=True)
    parser.add_argument(
        "--run-id",
        help="Required for exact smoke fixtures; omitted for signed owner/simulator input",
    )
    parser.add_argument("--steps", type=int, default=4)
    parser.add_argument("--seed", type=int, default=1729)
    parser.add_argument("--lr", type=float, default=0.0003)
    parser.add_argument("--worker-timeout", type=int, default=120)
    parser.add_argument("--context-bytes", type=int, default=1024)
    parser.add_argument("--width", type=int, default=256)
    parser.add_argument("--layers", type=int, default=6)
    parser.add_argument("--heads", type=int, default=8)
    parser.add_argument("--expansion", type=int, default=4)
    args = parser.parse_args()
    result = train_custom_candidate(**vars(args))
    print(json.dumps(result, indent=2))
    if isinstance(result, dict) and "status" in result and result["status"] != "candidate_trained_unreviewed":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
