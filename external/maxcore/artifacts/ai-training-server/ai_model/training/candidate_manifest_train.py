"""Offline bounded candidate training from fingerprinted corpus inputs.

Corpus: {"schema":1,"records":[{"text":"...", "license":"CC0-1.0",
"private":false,"source":"public source URL or authored provenance",
"author":"rights holder","purpose":"training"}]}.
Supported license identifiers are enforced by candidate_corpus. Metadata is a
declaration, not a legal determination; signed independent rights review is
required for quality selection. Runtime-validation/smoke records stay blocked.
An optional frozen holdout is supported for authored corpora. A validated live
awareness snapshot is trained whole; it does not claim quality or promotion.
Later quality selection still requires a separately frozen evaluation protocol
that is checked for overlap with every training record.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re

from ai_model.training.candidate_corpus import build_manifest, digest, smoke_records
from ai_model.training import candidate_lifecycle
from ai_model.training.public_curriculum import peak_stream, validate_peak_record


def read_pinned(path, expected, max_bytes=2_000_000):
    path = Path(path)
    if path.stat().st_size > max_bytes:
        raise ValueError("Input exceeds bounded file size")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("Input SHA256 mismatch")
    return json.loads(raw)


def train_from_manifest(corpus, corpus_sha256, holdout=None, holdout_sha256=None,
                        run_id=None, steps=4, seed=1729, lr=None, manual_backward=False,
                        context_tokens=128, architecture=None, model_config=None):
    data = read_pinned(corpus, corpus_sha256)
    stream = data.get("learning_stream")
    if stream is not None:
        if architecture not in (None, "public-content"):
            raise ValueError("Public learning streams require their bound public-content architecture")
        if stream != peak_stream(stream.get("model_config")):
            raise ValueError("Unknown or inconsistent public learning stream")
        for record in data.get("records", []):
            validate_peak_record(record)
        if model_config is not None and model_config != stream["model_config"]:
            raise ValueError("Requested model configuration differs from the pinned public stream")
        selected_architecture = "public-content"
    else:
        selected_architecture = architecture or "transformer"
        if selected_architecture == "public-content":
            raise ValueError("Public-content architecture requires its pinned learning stream")
    lr = (0.0003 if stream else 0.1) if lr is None else lr
    if not 1 <= steps <= 64 or not 0 < lr <= 0.2:
        raise ValueError("Bounded training requires steps 1..64 and learning rate (0,0.2]")
    if not isinstance(run_id, str) or not run_id:
        raise ValueError("Run ID required")
    holdouts = []
    if (holdout is None) != (holdout_sha256 is None):
        raise ValueError("Holdout path and SHA256 must be supplied together")
    if holdout is not None:
        frozen = read_pinned(holdout, holdout_sha256)
        if frozen.get("frozen") is not True or frozen.get("schema") != 1:
            raise ValueError("Independent schema-1 frozen holdout required")
        cases = frozen.get("cases", [])
        if not cases or len(cases) > 64:
            raise ValueError("Frozen holdout requires 1..64 cases")
        ids = set()
        for case in cases:
            if not isinstance(case.get("id"), str) or case["id"] in ids:
                raise ValueError("Unique holdout case IDs required")
            ids.add(case["id"])
            if not isinstance(case.get("prompt"), str) or not case["prompt"].strip():
                raise ValueError("Holdout prompts required")
            holdouts.append(case["prompt"])
            if case.get("expected"):
                holdouts.append(case["expected"])
    records = data.get("records")
    if data.get("schema") != 1 or not isinstance(records, list) or not records or len(records) > 10000:
        raise ValueError("Corpus schema-1 records required (1..10000)")
    if selected_architecture == "custom-content":
        if not manual_backward:
            raise ValueError("Custom content candidates require exclusive manual DigitalGPU training")
        if holdout is None:
            raise ValueError("Custom content candidates require a separately frozen holdout")
        if stream is not None:
            raise ValueError("Custom content candidates cannot inherit public-live learning policy")
        if model_config is not None and (
                not isinstance(model_config, dict)
                or set(model_config) != {"width", "layers", "heads", "expansion"}):
            raise ValueError("Custom content model configuration must specify all bounded dimensions")
        from ai_model.model.candidate_model import CustomContentTransformer
        CustomContentTransformer.validate_configuration(context_tokens, **(model_config or {}))
        from ai_model.training.candidate_corpus import validate_custom_candidate_records
        validate_custom_candidate_records(records)
        if records != smoke_records():
            if not re.fullmatch(r"internal-[0-9a-f]{32}", str(run_id or "")):
                raise ValueError("Signed custom training must use the parent-owned internal admission flow")
            marker = candidate_lifecycle.CANDIDATES.parent / "live_candidate_admissions" / run_id
            admission_file = marker / "admission.json"
            if (marker.is_symlink() or marker.resolve() != marker or not admission_file.is_file()):
                raise ValueError("Signed custom training admission is missing")
            admission = json.loads(admission_file.read_text())
            if admission.get("run_id") != run_id or admission.get("state") != "pending":
                raise ValueError("Signed custom training admission is not pending")
    if any(r.get("purpose") not in ("training", "smoke-only", "runtime-validation")
           for r in records):
        raise ValueError("Explicit corpus purpose required")
    live_records = [r for r in records
                    if isinstance(r, dict) and "live_provenance" in r]
    if live_records:
        if len(live_records) != len(records):
            raise ValueError("Mixed live and offline text corpora are not eligible")
        from ai_model.training.live_learning import require_peak_training_rights
        require_peak_training_rights(records)
        if holdout is None:
            raise ValueError("Live text training requires a separately frozen, rights-cleared holdout")
    known_smoke = {digest(r["text"]) for r in smoke_records()}
    smoke = any(r["purpose"] != "training" or digest(r["text"]) in known_smoke
                for r in records)
    # Runtime fixtures cannot be relabeled as quality-eligible.
    normalized_records = [dict(r, purpose="smoke-only") for r in records] if smoke else records
    manifest = build_manifest(
        normalized_records,
        holdouts,
        smoke_only=smoke,
        allow_live_without_holdout=not smoke and not holdouts,
    )
    if any(r["reason"] != "duplicate" for r in manifest["rejected"]):
        raise ValueError("Corpus contains holdout overlap or secret/PII; training refused")
    result = candidate_lifecycle.train_validated(run_id, steps, seed, selected_architecture, manifest,
                             holdout_sha256=holdout_sha256, input_sha256=corpus_sha256, lr=lr,
                             manual_backward=manual_backward, context_tokens=context_tokens,
                              learning_stream=stream, holdout_texts=holdouts if holdout is not None else None,
                              model_config=model_config)
    # Preserve exact approved input bytes so the data fingerprint is verifiable.
    raw = Path(corpus).read_bytes()
    if hashlib.sha256(raw).hexdigest() != corpus_sha256:
        (candidate_lifecycle.CANDIDATES / run_id / "FAILED").touch(exist_ok=True)
        raise ValueError("Corpus changed during training")
    with (candidate_lifecycle.CANDIDATES / run_id / "input.manifest.json").open("xb") as stream:
        stream.write(raw)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("corpus", "corpus-sha256", "run-id"):
        parser.add_argument("--" + flag, required=True)
    parser.add_argument("--holdout")
    parser.add_argument("--holdout-sha256")
    parser.add_argument("--steps", type=int, default=4)
    parser.add_argument("--seed", type=int, default=1729)
    parser.add_argument("--lr", type=float)
    parser.add_argument("--context-tokens", type=int, default=128)
    parser.add_argument("--architecture", choices=("transformer", "custom-content"))
    parser.add_argument("--width", type=int)
    parser.add_argument("--layers", type=int)
    parser.add_argument("--heads", type=int)
    parser.add_argument("--expansion", type=int)
    parser.add_argument("--manual-backward", action="store_true",
                        help="Fully DigitalGPU-dispatched reverse mode; no torch autograd accumulation")
    arguments = vars(parser.parse_args())
    dimensions = {key: arguments.pop(key) for key in ("width", "layers", "heads", "expansion")}
    if arguments["architecture"] == "custom-content":
        if any(value is None for value in dimensions.values()):
            parser.error("custom-content requires --width, --layers, --heads and --expansion")
        arguments["model_config"] = dimensions
    elif any(value is not None for value in dimensions.values()):
        parser.error("model dimensions are only valid with --architecture custom-content")
    print(json.dumps(train_from_manifest(**arguments), indent=2))


if __name__ == "__main__":
    main()
