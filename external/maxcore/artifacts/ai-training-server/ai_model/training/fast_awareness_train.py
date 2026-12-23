"""Record-time awareness-conditioned trainer for operational text serving.

This path is deliberately separate from the certified candidate registry:

* It trains a small native-torch transformer on MaxCore-authored synthetic
  captions plus the live awareness snapshot identity.
* It writes a checkpoint that can be served immediately by ``FastModelAdapter``.
* It never creates release evidence and never makes ``model_loaded`` true.
  The signed-review path remains the only source of a certified release claim.

The model is intentionally compact so a bounded run completes in under a
minute on the CPU host. Training uses native torch because the in-house GEMM
path is optimised for large models and is slower for this small, short-context
workload. Serving therefore records ``backend_scope=cpu-torch-operational``.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

import torch
import torch.nn as nn
import torch.nn.functional as F

from ai_model.model.tokenizer import BPETokenizer
from ai_model.training import awareness_curriculum
from ai_model.training.config import TrainConfig
from ai_model.training.dataset import CreativeDataset, extract_text_from_item
from ai_model.training.trainer import train as run_training
from ai_model.training.storage import training_root
from ai_model.generation.modalities import OUTPUT_MODALITIES

ROOT = Path(__file__).resolve().parents[2]
CORPUS_PATH = ROOT / "training" / "combined_training_data.json"
ARCHITECTURE = "fast-awareness-transformer-v1"
OPERATIONAL_SCOPE = "cpu-torch-operational"
MIN_PROMPT_TOKENS = 32


def state_root() -> Path:
    """Return the durable fast-model directory and create it with 0700."""
    configured = os.environ.get("MAXCORE_FAST_MODEL_DIR")
    if configured:
        directory = Path(configured)
        if not directory.is_absolute():
            raise ValueError("MAXCORE_FAST_MODEL_DIR must be absolute")
    elif os.environ.get("MAXCORE_MODEL_STATE_DIR"):
        directory = training_root(ROOT) / "fast_models"
    else:
        directory = Path.home() / ".local" / "state" / "maxcore" / "fast_models"
    if directory.is_symlink() or directory.resolve() != directory.absolute():
        raise ValueError("Fast-model directory cannot contain symlinks")
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    return directory


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def awareness_descriptor(engine=None) -> dict:
    """Read the live awareness layer without copying source-authored text."""
    descriptor = {
        "ready": False,
        "snapshot_id": None,
        "collected_at": None,
        "domains": [],
        "source_count": 0,
    }
    try:
        if engine is None:
            from ai_model.awareness import get_engine

            engine = get_engine()
        snapshot = engine.current_snapshot()
        if snapshot is None:
            return descriptor
        document = snapshot.to_dict() if hasattr(snapshot, "to_dict") else {}
        records = document.get("records") if isinstance(document, dict) else None
        domains = sorted(
            {
                str(row.get("domain"))
                for row in (records or [])
                if isinstance(row, dict) and row.get("domain")
            }
        )
        sources = sorted(
            {
                str(row.get("source"))
                for row in (records or [])
                if isinstance(row, dict) and row.get("source")
            }
        )
        descriptor.update(
            ready=True,
            snapshot_id=getattr(snapshot, "id", None),
            collected_at=getattr(snapshot, "created_at", None),
            domains=domains,
            source_count=len(sources),
        )
    except Exception:
        # Awareness is optional metadata for this operational model. A scan
        # failure must not stop an otherwise valid local training run.
        return descriptor
    return descriptor


def load_parallel_script_records(path: str | Path, limit: int = 2000) -> list[dict]:
    """Load multimodal script records exported by ``parallel_script_engine``.

    Only the prompt and completion are copied. The exporter deliberately omits
    raw awareness text, so no caller or source-authored text leaks into the
    training corpus.
    """
    source = Path(path)
    if source.is_symlink() or not source.is_file():
        raise FileNotFoundError(f"Parallel script records missing: {source}")
    items: list[dict] = []
    seen: set[str] = set()
    with source.open("r", encoding="utf-8") as stream:
        for line in stream:
            if len(items) >= max(1, int(limit)):
                break
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict):
                continue
            if str(row.get("content_type", "")) not in OUTPUT_MODALITIES:
                continue
            prompt = str(row.get("prompt", "")).strip()
            completion = str(row.get("completion", "")).strip()
            if not prompt or not completion:
                continue
            text = f"{prompt} {completion}".strip()
            if not 25 <= len(text) <= 4000:
                continue
            fingerprint = hashlib.sha256(
                " ".join(text.split()).casefold().encode()
            ).hexdigest()
            if fingerprint in seen:
                continue
            seen.add(fingerprint)
            items.append(
                {
                    "text": text,
                    "source": "parallel_script_engine",
                    "content_type": row["content_type"],
                    "script_id": str(row.get("id", "")),
                    "awareness_snapshot_id": str(row.get("awareness_snapshot_id", "")),
                }
            )
    return items


def load_items(limit: int = 4000) -> list[dict]:
    """Load MaxCore-authored synthetic captions in a stable order."""
    if not CORPUS_PATH.is_file():
        raise FileNotFoundError(f"Fast training corpus missing: {CORPUS_PATH}")
    raw = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not raw:
        raise ValueError("Fast training corpus must be a non-empty list")
    items, seen = [], set()
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        # Match the inference prompt shape exactly: the caller brief precedes
        # the explicit hook stage, then the model continues with the body and
        # CTA. The shared extractor keeps structured stages but drops the
        # caption idea that ScriptAgent places before <STAGE_HOOK>.
        structured = any(entry.get(key) for key in ("hook", "body", "cta"))
        if structured:
            idea = str(entry.get("text") or entry.get("idea") or "").strip()
            stages = extract_text_from_item(entry).strip()
            text = f"{idea} {stages}".strip() if idea else stages
        else:
            text = extract_text_from_item(entry).strip()
        if not 25 <= len(text) <= 4000:
            continue
        fingerprint = hashlib.sha256(" ".join(text.split()).casefold().encode()).hexdigest()
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        item = dict(entry)
        item["text"] = text
        items.append(item)
        if len(items) >= max(1, int(limit)):
            break
    if len(items) < 32:
        raise ValueError("Fast training corpus has too few usable records")
    return items


class FastCausalLM(nn.Module):
    """Small decoder-only transformer with a compatibility ``max_len``/``pos_emb``."""

    def __init__(
        self,
        vocab_size: int,
        *,
        dim: int = 128,
        layers: int = 2,
        heads: int = 4,
        max_len: int = 256,
        dropout: float = 0.05,
    ):
        super().__init__()
        if not 1 <= layers <= 8 or not 1 <= heads <= 12 or dim % heads:
            raise ValueError("Invalid fast model dimensions")
        self.vocab_size = int(vocab_size)
        self.max_len = int(max_len)
        self.dim = int(dim)
        self.token_emb = nn.Embedding(self.vocab_size, dim)
        self.pos_emb = nn.Embedding(self.max_len, dim)
        self.blocks = nn.ModuleList(
            [
                nn.TransformerEncoderLayer(
                    d_model=dim,
                    nhead=heads,
                    dim_feedforward=dim * 4,
                    dropout=dropout,
                    activation="gelu",
                    batch_first=True,
                    norm_first=True,
                )
                for _ in range(layers)
            ]
        )
        self.norm = nn.LayerNorm(dim)
        self.head = nn.Linear(dim, self.vocab_size, bias=False)
        self.head.weight = self.token_emb.weight
        self._init_weights(layers)

    def _init_weights(self, layers: int) -> None:
        std = 0.02
        residual = std / math.sqrt(2 * layers)
        for name, parameter in self.named_parameters():
            if "head" in name:
                continue
            if parameter.dim() >= 2:
                nn.init.normal_(
                    parameter,
                    mean=0.0,
                    std=residual if ("out_proj" in name or "linear2" in name) else std,
                )
            elif "bias" in name:
                nn.init.zeros_(parameter)
        nn.init.normal_(self.token_emb.weight, mean=0.0, std=std)

    def forward(self, ids: torch.Tensor) -> torch.Tensor:
        if ids.ndim != 2 or not 1 <= ids.shape[1] <= self.max_len:
            raise ValueError("Fast model sequence outside its context bound")
        length = ids.shape[1]
        positions = torch.arange(length, device=ids.device).unsqueeze(0)
        hidden = self.token_emb(ids) + self.pos_emb(positions)
        mask = torch.triu(
            torch.full((length, length), float("-inf"), device=ids.device),
            diagonal=1,
        )
        for block in self.blocks:
            hidden = block(hidden, src_mask=mask)
        return self.head(self.norm(hidden))

    @torch.no_grad()
    def generate(
        self,
        token_ids: list[int],
        max_new_tokens: int,
        *,
        temperature: float,
        top_p: float,
        top_k: int,
        repetition_penalty: float,
        min_length: int,
        eos_id: int,
        pad_id: int,
        unk_id: int,
        stage_ids: Optional[dict] = None,
        bfloat16: bool = False,
    ) -> list[int]:
        if not token_ids:
            raise ValueError("Fast model generation requires a non-empty prompt")
        generated: list[int] = []
        stage = "hook"
        hook_tokens = 0
        body_tokens = 0
        cta_tokens = 0
        rng = torch.Generator(device="cpu")
        rng.manual_seed(1729)
        with torch.autocast("cpu", dtype=torch.bfloat16, enabled=bfloat16):
            for step in range(max_new_tokens):
                window = token_ids[-self.max_len :]
                logits = self(torch.tensor([window], dtype=torch.long))[0, -1].float()
                logits[pad_id] = float("-inf")
                logits[unk_id] = float("-inf")
                if step < min_length or stage_ids:
                    # With stage grammar active, EOS is legal only after a
                    # complete hook, body and a usable CTA. Otherwise the
                    # adapter would return a fragment ScriptAgent must reject.
                    if not stage_ids or stage != "cta" or cta_tokens < 6:
                        logits[eos_id] = float("-inf")
                if stage_ids:
                    hook_id = stage_ids.get("hook")
                    body_id = stage_ids.get("body")
                    cta_id = stage_ids.get("cta")
                    if stage == "hook":
                        # A hook must exist before the body, and the CTA can
                        # never precede the body. These are grammar constraints,
                        # not invented text.
                        if hook_tokens >= 20:
                            logits[:] = float("-inf")
                            logits[body_id] = 0.0
                        else:
                            logits[hook_id] = float("-inf")
                            logits[cta_id] = float("-inf")
                            if hook_tokens < 6:
                                logits[body_id] = float("-inf")
                    elif stage == "body":
                        if body_tokens >= 42:
                            logits[:] = float("-inf")
                            logits[cta_id] = 0.0
                        else:
                            logits[hook_id] = float("-inf")
                            logits[body_id] = float("-inf")
                            if body_tokens < 12:
                                logits[cta_id] = float("-inf")
                    else:
                        logits[hook_id] = float("-inf")
                        logits[body_id] = float("-inf")
                        logits[cta_id] = float("-inf")
                        if cta_tokens >= 14:
                            logits[:] = float("-inf")
                            logits[eos_id] = 0.0
                if generated:
                    for token in set(generated[-64:]):
                        value = logits[token]
                        logits[token] = value / repetition_penalty if value > 0 else value * repetition_penalty
                if temperature <= 0:
                    token = int(torch.argmax(logits).item())
                else:
                    logits = logits / max(temperature, 1e-6)
                    if 0 < top_k < logits.numel():
                        threshold = torch.topk(logits, top_k).values[-1]
                        logits[logits < threshold] = float("-inf")
                    probabilities = F.softmax(logits, dim=-1)
                    if 0.0 < top_p < 1.0:
                        ordered, indices = torch.sort(probabilities, descending=True)
                        cumulative = torch.cumsum(ordered, dim=0)
                        keep = cumulative - ordered <= top_p
                        keep[0] = True
                        probabilities = torch.zeros_like(probabilities)
                        probabilities[indices[keep]] = ordered[keep]
                    total = float(probabilities.sum().item())
                    if not math.isfinite(total) or total <= 0:
                        raise ValueError("Fast model sampling produced no probability mass")
                    probabilities = probabilities / total
                    token = int(torch.multinomial(probabilities, 1, generator=rng).item())
                if token == eos_id:
                    break
                generated.append(token)
                token_ids.append(token)
                if stage_ids:
                    if token == stage_ids.get("body") and stage == "hook":
                        stage, body_tokens = "body", 0
                        continue
                    if token == stage_ids.get("cta") and stage == "body":
                        stage, cta_tokens = "cta", 0
                        continue
                    if stage == "hook":
                        hook_tokens += 1
                    elif stage == "body":
                        body_tokens += 1
                    elif stage == "cta":
                        cta_tokens += 1
        return generated


def _script_quality(text: str) -> tuple[bool, str]:
    """Conservative gate before the operational model can replace the composer."""
    if text.count("<STAGE_HOOK>") > 1 or text.count("<STAGE_BODY>") != 1 or text.count("<STAGE_CTA>") != 1:
        return False, "stage structure"
    hook, remainder = text.split("<STAGE_BODY>", 1)
    body, cta = remainder.split("<STAGE_CTA>", 1)
    hook_words = hook.replace("<STAGE_HOOK>", " ").split()
    body_words = body.split()
    cta_words = cta.split()
    if not 4 <= len(hook_words) <= 35:
        return False, "hook length"
    if not 8 <= len(body_words) <= 90:
        return False, "body length"
    if not 2 <= len(cta_words) <= 25:
        return False, "cta length"
    if body.count("|") > 2 or cta.count("|") > 0:
        return False, "metadata leak"
    words = (" ".join(hook_words + body_words + cta_words)).lower().split()
    trigrams = [tuple(words[index:index + 3]) for index in range(max(0, len(words) - 2))]
    if trigrams and max(trigrams.count(row) for row in set(trigrams)) > 2:
        return False, "repetition"
    return True, "ok"


def _build_dataset(
    items: list[dict],
    tokenizer: BPETokenizer,
    max_len: int,
    corpus_file: Path,
) -> CreativeDataset:
    corpus_file.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
    return CreativeDataset(str(corpus_file), tokenizer, max_len=max_len)


def train_fast(
    *,
    steps: int = 180,
    epochs: int = 2,
    max_records: int = 3000,
    max_len: int = 256,
    dim: int = 128,
    layers: int = 2,
    heads: int = 4,
    vocab_size: int = 1600,
    batch_size: int = 16,
    lr: float = 1e-3,
    seed: int = 1729,
    engine=None,
    output_dir: Optional[Path] = None,
    run_id: Optional[str] = None,
    supplemental_path: str = "",
    holdout_ratio: float = 0.15,
    publish_latest: bool = True,
) -> dict:
    """Train one bounded fast model and write its checkpoint and report."""
    if not 20 <= steps <= 4000:
        raise ValueError("Fast training steps must be in 20..4000")
    if not 1 <= epochs <= 20:
        raise ValueError("Fast training epochs must be in 1..20")
    if not 128 <= max_records <= 10000:
        raise ValueError("Fast training records must be in 128..10000")
    if not 64 <= max_len <= 1024:
        raise ValueError("Fast training context must be in 64..1024")
    if not 16 <= dim <= 512 or not 1 <= layers <= 8 or dim % heads:
        raise ValueError("Invalid fast training model dimensions")
    if not 128 <= vocab_size <= 8000:
        raise ValueError("Fast training vocabulary must be in 128..8000")

    torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
    torch.manual_seed(seed)
    started = time.time()
    run = run_id or f"fast-{uuid.uuid4().hex}"
    destination = Path(output_dir) if output_dir else state_root() / "runs" / run
    if destination.exists():
        raise ValueError("Fast training run directory already exists")
    destination.mkdir(parents=True, mode=0o700)

    # Awareness enters as a numerical profile only. The profile falls back to
    # the last valid scan, then to neutral weights, so this run never waits on
    # a scanner or a storage outage.
    profile = awareness_curriculum.read_profile(engine)
    awareness = {
        "ready": profile.get("snapshot_id") is not None,
        "snapshot_id": profile.get("snapshot_id"),
        "collected_at": profile.get("collected_at"),
        "domains": sorted(
            domain
            for domain, stats in (profile.get("domains") or {}).items()
            if int(stats.get("records") or 0) > 0
        ),
        "source_count": int((profile.get("totals") or {}).get("sources") or 0),
        "profile_source": profile.get("source"),
        "profile_stale": bool(profile.get("stale")),
    }
    supplemental = (
        load_parallel_script_records(supplemental_path, 10000)
        if supplemental_path else []
    )
    pool = load_items(10000)
    # The frozen holdout is fixed by authored-text fingerprints. It is chosen
    # before supplemental records are added, so its evaluation basis stays
    # stable when an operator updates the supplemental file.
    train_pool, holdout = awareness_curriculum.split_holdout(
        pool, ratio=holdout_ratio
    )
    if supplemental:
        seen = {
            hashlib.sha256(" ".join(item["text"].split()).casefold().encode()).hexdigest()
            for item in pool
        }
        for item in supplemental:
            fingerprint = hashlib.sha256(
                " ".join(item["text"].split()).casefold().encode()
            ).hexdigest()
            if fingerprint not in seen:
                seen.add(fingerprint)
                train_pool.append(item)
    weights = awareness_curriculum.domain_weights(profile)
    items, curriculum = awareness_curriculum.select_curriculum(
        train_pool, weights, max_records
    )
    if len(items) < 32:
        raise ValueError("Fast training curriculum has too few usable records")
    texts = [item["text"] for item in items]
    tokenizer = BPETokenizer()
    tokenizer.train(texts, vocab_size=vocab_size, min_freq=2)
    dataset = _build_dataset(items, tokenizer, max_len, destination / "corpus.json")
    model = FastCausalLM(
        tokenizer.vocab_size,
        dim=dim,
        layers=layers,
        heads=heads,
        max_len=max_len,
    )
    config = TrainConfig(
        {
            "model": {"dim": dim, "layers": layers, "heads": heads, "max_len": max_len},
            "train": {
                "data_path": str(destination / "corpus.json"),
                "lr": lr,
                "batch_size": batch_size,
                "epochs": epochs,
                "use_autocast": False,
                "max_steps": steps,
            },
        }
    )
    # The shared trainer keeps a conservative accumulation default for long
    # corpora. This bounded path needs every optimizer step it was granted.
    config.gradient_accumulation_steps = 1
    result = run_training(model, dataset, tokenizer, config, device="cpu")

    tokenizer.freeze()
    model.eval()
    holdout_metrics = awareness_curriculum.measure_holdout(
        model, tokenizer, [record["text"] for record in holdout], max_len
    ) if holdout else {
        "records": 0,
        "tokens": 0,
        "characters": 0,
        "negative_log_likelihood": 0.0,
        "bits_per_character": None,
    }
    holdout_fingerprints = sorted(
        hashlib.sha256(
            " ".join(record["text"].split()).casefold().encode()
        ).hexdigest()
        for record in holdout
    )
    checkpoint = destination / "fast-model.pt"
    torch.save(
        {
            "schema": 1,
            "architecture": ARCHITECTURE,
            "operational_only": True,
            "state_dict": model.state_dict(),
            "vocab": tokenizer.vocab,
            "inv_vocab": tokenizer.inv_vocab,
            "merges": tokenizer.merges,
            "config": {
                "dim": dim,
                "layers": layers,
                "heads": heads,
                "max_len": max_len,
            },
            "tokenizer_version": f"bpe-{tokenizer.vocab_size}",
            "awareness": awareness,
            "training": {
                "steps": result.get("steps", steps),
                "epochs": epochs,
                "validation_loss": result.get("final_loss"),
                "perplexity": result.get("perplexity"),
                "elapsed_seconds": result.get("elapsed_seconds"),
                "seed": seed,
                "lr": lr,
                "batch_size": batch_size,
                "records": len(items),
            },
        },
        checkpoint,
    )
    elapsed = time.time() - started
    report = {
        "schema": 1,
        "run_id": run,
        "architecture": ARCHITECTURE,
        "operational_only": True,
        "backend_scope": OPERATIONAL_SCOPE,
        "quality_scope": "frozen_authored_holdout",
        "steps": result.get("steps", steps),
        "epochs": epochs,
        "records": len(items),
        "supplemental_records": len(supplemental),
        "trained_tokens": int(result.get("samples", 0)) * max_len,
        "validation_loss": result.get("final_loss"),
        "perplexity": result.get("perplexity"),
        "elapsed_seconds": round(elapsed, 3),
        "checkpoint_path": str(checkpoint),
        "checkpoint_sha256": _sha256(checkpoint),
        "corpus_sha256": _sha256(destination / "corpus.json"),
        "awareness": awareness,
        "awareness_profile": profile,
        "curriculum": curriculum,
        "holdout": {
            **holdout_metrics,
            "policy": "frozen-authored-holdout-v1",
            "ratio": holdout_ratio,
            "source": "combined_training_data.json",
            "fingerprints_sha256": hashlib.sha256(
                "\n".join(holdout_fingerprints).encode()
            ).hexdigest(),
        },
        "model_config": {"dim": dim, "layers": layers, "heads": heads, "max_len": max_len},
        "started_at": started,
        "finished_at": time.time(),
        "promotion_performed": False,
        "trained_checkpoint_loaded": False,
    }
    (destination / "report.json").write_text(
        json.dumps(report, indent=2, sort_keys=True), encoding="utf-8"
    )
    if publish_latest:
        _write_pointer(
            state_root() / "latest.json",
            run_id=run,
            report_path=destination / "report.json",
            checkpoint=checkpoint,
            checkpoint_sha256=report["checkpoint_sha256"],
        )
    report["destination"] = str(destination)
    return report


class FastModelAdapter:
    """ScriptAgent-compatible adapter for an operational fast checkpoint."""

    def __init__(self, checkpoint: Path):
        from ai_model.generation.live_serving import LiveModelUnavailable

        self._unavailable = LiveModelUnavailable
        checkpoint = Path(checkpoint)
        if checkpoint.is_symlink() or not checkpoint.is_file():
            raise ValueError("Fast checkpoint is missing or a symlink")
        state = torch.load(checkpoint, map_location="cpu", weights_only=True)
        if state.get("architecture") != ARCHITECTURE or state.get("operational_only") is not True:
            raise ValueError("Not an operational fast checkpoint")
        config = state.get("config") or {}
        self.model = FastCausalLM(
            len(state["vocab"]),
            dim=config["dim"],
            layers=config["layers"],
            heads=config["heads"],
            max_len=config["max_len"],
        )
        self.model.load_state_dict(state["state_dict"], strict=True)
        self.model.eval()
        self.tokenizer = BPETokenizer()
        self.tokenizer.vocab = dict(state["vocab"])
        self.tokenizer.inv_vocab = {int(k): v for k, v in state["inv_vocab"].items()}
        self.tokenizer.merges = [tuple(pair) for pair in state.get("merges", [])]
        self.tokenizer._merge_ranks = {
            pair: index for index, pair in enumerate(self.tokenizer.merges)
        }
        self.tokenizer.freeze()
        self.max_len = self.model.max_len
        self.checkpoint_sha256 = _sha256(checkpoint)
        self.operational_only = True
        self.inference_backend_exclusive = False
        self.training_backend_exclusive = False
        self.runtime_only = False
        self.unreleased = True
        self.awareness = state.get("awareness") or {}
        self.training = state.get("training") or {}
        self._pad = self.tokenizer.token_to_id("<PAD>")
        self._unk = self.tokenizer.token_to_id("<UNK>")
        self._eos = self.tokenizer.token_to_id("<EOS>")
        self._bos = self.tokenizer.token_to_id("<BOS>")

    def status(self) -> dict:
        return {
            "checkpoint_sha256": self.checkpoint_sha256,
            "max_len": self.max_len,
            "operational_only": True,
            "backend_scope": OPERATIONAL_SCOPE,
            "awareness": self.awareness,
            "training": self.training,
            "trained_checkpoint_loaded": False,
        }

    def generate(
        self,
        prompt: str,
        max_new_tokens: int = 80,
        temperature: float = 0.8,
        top_p: float = 0.92,
        top_k: int = 50,
        repetition_penalty: float = 1.15,
        min_length: int = 20,
        seed: int | None = None,
        snapshot_hash: str | None = None,
    ) -> str:
        try:
            encoded = self.tokenizer.encode(prompt or "")
            ids = list(getattr(encoded, "ids", encoded))
            if not ids:
                ids = [self._bos]
            room = self.max_len - len(ids) - 1
            if room < MIN_PROMPT_TOKENS:
                raise self._unavailable(
                    "Fast model prompt exceeds its operational context budget"
                )
            tokens = self.model.generate(
                ids,
                min(int(max_new_tokens), room),
                temperature=float(temperature),
                top_p=float(top_p),
                top_k=int(top_k),
                repetition_penalty=max(1.0, float(repetition_penalty)),
                min_length=int(min_length),
                eos_id=self._eos,
                pad_id=self._pad,
                unk_id=self._unk,
                stage_ids={
                    "hook": self.tokenizer.token_to_id("<STAGE_HOOK>"),
                    "body": self.tokenizer.token_to_id("<STAGE_BODY>"),
                    "cta": self.tokenizer.token_to_id("<STAGE_CTA>"),
                },
            )
            text = self.tokenizer.decode(tokens).strip()
            if not text:
                raise self._unavailable("Fast model produced no text")
            if "<STAGE_BODY>" not in text or "<STAGE_CTA>" not in text:
                raise self._unavailable("Fast model did not produce a complete script")
            acceptable, reason = _script_quality(text)
            if not acceptable:
                raise self._unavailable(f"Fast model script failed {reason} check")
            try:
                from ai_model.request_intelligence import looks_garbled

                if looks_garbled(text, whitelist=prompt):
                    raise self._unavailable("Fast model script failed readability check")
            except ImportError:
                pass
            return text
        except self._unavailable:
            raise
        except Exception as exc:
            # ScriptAgent falls back to the live-awareness composer when this
            # operational model cannot serve the request.
            raise self._unavailable("Fast operational model unavailable") from exc

    def generate_batch(self, prompts, max_new_tokens=30, **kwargs):
        return [self.generate(prompt, max_new_tokens, **kwargs) for prompt in prompts]


def _write_pointer(
    path: Path,
    *,
    run_id: str,
    report_path: Path,
    checkpoint: Path,
    checkpoint_sha256: str,
    **extra: Any,
) -> dict:
    payload = {
        "schema": 1,
        "run_id": run_id,
        "report": str(report_path),
        "checkpoint": str(checkpoint),
        "checkpoint_sha256": checkpoint_sha256,
        "updated_at": time.time(),
        **extra,
    }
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
    return payload


def champion_path() -> Path:
    return state_root() / "champion.json"


def load_champion() -> Optional[dict]:
    """Return the validated champion pointer, without loading its model."""
    try:
        pointer = champion_path()
        if pointer.is_symlink() or not pointer.is_file():
            return None
        document = json.loads(pointer.read_text(encoding="utf-8"))
        if not isinstance(document, dict) or document.get("schema") != 1:
            return None
        checkpoint = Path(document["checkpoint"])
        report_path = Path(document["report"])
        root = state_root()
        if (
            checkpoint.is_symlink()
            or report_path.is_symlink()
            or not checkpoint.is_file()
            or not report_path.is_file()
            or root not in checkpoint.parents
            or root not in report_path.parents
        ):
            return None
        if document.get("checkpoint_sha256") != _sha256(checkpoint):
            return None
        return document
    except Exception:
        return None


def publish_champion(report: dict, *, cycle: Optional[int] = None) -> dict:
    """Record a promoted checkpoint as the served champion and boot pointer."""
    checkpoint = Path(report["checkpoint_path"])
    destination = (
        Path(report["destination"])
        if report.get("destination")
        else checkpoint.parent
    )
    holdout = report.get("holdout") or {}
    profile = report.get("awareness_profile") or {}
    checkpoint_sha256 = report.get("checkpoint_sha256") or _sha256(checkpoint)
    promoted = _write_pointer(
        champion_path(),
        run_id=report["run_id"],
        report_path=destination / "report.json",
        checkpoint=checkpoint,
        checkpoint_sha256=checkpoint_sha256,
        holdout_bits_per_character=holdout.get("bits_per_character"),
        holdout_fingerprint=holdout.get("fingerprints_sha256"),
        awareness_snapshot_id=profile.get("snapshot_id"),
        awareness_source=profile.get("source"),
        promoted_at=time.time(),
        cycle=cycle,
    )
    _write_pointer(
        state_root() / "latest.json",
        run_id=report["run_id"],
        report_path=destination / "report.json",
        checkpoint=checkpoint,
        checkpoint_sha256=checkpoint_sha256,
    )
    return promoted


def _load_pointer(pointer: Path) -> tuple[Optional[FastModelAdapter], Optional[dict]]:
    try:
        if pointer.is_symlink() or not pointer.is_file():
            return None, None
        selected = json.loads(pointer.read_text(encoding="utf-8"))
        checkpoint = Path(selected["checkpoint"])
        report_path = Path(selected["report"])
        root = state_root()
        if (
            checkpoint.is_symlink()
            or report_path.is_symlink()
            or root not in checkpoint.parents
            or root not in report_path.parents
        ):
            return None, None
        report = json.loads(report_path.read_text(encoding="utf-8"))
        if report.get("checkpoint_sha256") != _sha256(checkpoint):
            return None, None
        return FastModelAdapter(checkpoint), report
    except Exception:
        return None, None


def load_latest_adapter() -> tuple[Optional[FastModelAdapter], Optional[dict]]:
    """Load the last promoted champion, then the legacy latest run."""
    adapter, report = _load_pointer(champion_path())
    if adapter is not None:
        return adapter, report
    return _load_pointer(state_root() / "latest.json")


@dataclass
class FastTrainService:
    """Single-owner background trainer with an optional continuous loop.

    The lifecycle mirrors the platform self-evolution engine: one owner, a
    start/stop gate, an immediate first cycle, a fixed interval, overlap
    protection, durable cycle state, and honest status. A cycle trains one
    operational checkpoint, validates it on the held-out split, and installs
    it through ``on_ready``. A failed cycle leaves the served model untouched
    and the loop continues on its next interval.
    """

    engine_factory: Callable[[], Any]
    on_ready: Optional[Callable[[dict], None]] = None
    continuous: bool = False
    interval_seconds: int = 3600
    min_gain: float = awareness_curriculum.DEFAULT_MIN_GAIN
    _champion: Optional[dict] = field(default=None, repr=False)
    _lock: Any = field(default_factory=threading.RLock)
    _thread: Optional[threading.Thread] = None
    _stop: threading.Event = field(default_factory=threading.Event)
    _wake: threading.Event = field(default_factory=threading.Event)
    _cycle_guard: threading.Lock = field(default_factory=threading.Lock)
    _persist_lock: threading.Lock = field(default_factory=threading.Lock)
    _run_kwargs: dict = field(default_factory=dict)
    _state: dict = field(
        default_factory=lambda: {
            "training": "idle",
            "running": False,
            "loop_running": False,
            "continuous": False,
            "interval_seconds": 3600,
            "cycle": 0,
            "next_run_at": None,
            "interval_healthy": False,
            "loaded": False,
            "run_id": None,
            "started_at": None,
            "finished_at": None,
            "error": None,
            "last_error": None,
            "report": None,
            "adapter_status": None,
            "champion": None,
            "last_candidate": None,
            "promotions": 0,
            "rejections": 0,
            "history": [],
        }
    )

    def __post_init__(self) -> None:
        self.interval_seconds = max(60, min(86400, int(self.interval_seconds)))
        self.min_gain = max(0.0, min(0.5, float(self.min_gain)))
        self._champion = load_champion()
        self._state.update(
            continuous=bool(self.continuous),
            interval_seconds=self.interval_seconds,
            min_gain=self.min_gain,
            champion=self._champion_summary(),
        )
        self._restore_state()

    def _champion_summary(self) -> Optional[dict]:
        if not self._champion:
            return None
        return {
            "run_id": self._champion.get("run_id"),
            "checkpoint_sha256": self._champion.get("checkpoint_sha256"),
            "holdout_bits_per_character": self._champion.get(
                "holdout_bits_per_character"
            ),
            "awareness_snapshot_id": self._champion.get("awareness_snapshot_id"),
            "promoted_at": self._champion.get("promoted_at"),
            "cycle": self._champion.get("cycle"),
        }

    def status(self) -> dict:
        with self._lock:
            state = json.loads(json.dumps(self._state))
        # Same health rule as the self-evolution engine: a sleeping loop is
        # healthy while its next run is not more than half an interval late.
        if state.get("loop_running") and state.get("running"):
            state["interval_healthy"] = True
        elif state.get("loop_running") and state.get("next_run_at"):
            interval = float(state.get("interval_seconds") or 0)
            state["interval_healthy"] = (
                time.time() < float(state["next_run_at"]) + interval * 0.5
            )
        else:
            state["interval_healthy"] = False
        return state

    def start(self, **kwargs) -> dict:
        """Run now. Wake a sleeping loop instead of starting a second one."""
        with self._lock:
            self._run_kwargs = dict(kwargs)
            if self._thread is not None and self._thread.is_alive():
                if self._state["running"]:
                    # The cycle guard is honest: never overlap two trainers.
                    return {"started": False, "status": self.status()}
                self._state.update(
                    training="starting",
                    error=None,
                    started_at=time.time(),
                    finished_at=None,
                )
                self._wake.set()
                return {"started": True, "woke": True, "status": self.status()}
            self._stop.clear()
            self._wake.clear()
            self._state.update(
                training="starting",
                running=True,
                loop_running=bool(self.continuous),
                continuous=bool(self.continuous),
                interval_seconds=self.interval_seconds,
                error=None,
                started_at=time.time(),
                finished_at=None,
                next_run_at=None,
            )
            target = self._loop if self.continuous else self._run_once
            self._thread = threading.Thread(
                target=target, name="fast-awareness-trainer", daemon=True
            )
            self._thread.start()
        self._persist()
        return {"started": True, "status": self.status()}

    def stop(self) -> dict:
        """Stop the loop after the active cycle, if any. Never kills a thread."""
        with self._lock:
            # Keep the configured mode so a later start resumes the loop.
            self._state["continuous"] = False
            self._stop.set()
            self._wake.set()
            if self._state["running"]:
                self._state["training"] = "stopping"
            else:
                self._state.update(training="stopped", next_run_at=None)
        self._persist()
        return {"stopped": True, "status": self.status()}

    def _loop(self) -> None:
        try:
            while not self._stop.is_set():
                self._run_cycle()
                if self._stop.is_set() or not self.continuous:
                    break
                with self._lock:
                    self._state.update(
                        training="sleeping",
                        running=False,
                        next_run_at=time.time() + self.interval_seconds,
                    )
                self._persist()
                self._wake.wait(self.interval_seconds)
                self._wake.clear()
        finally:
            with self._lock:
                self._state.update(
                    training="stopped",
                    running=False,
                    loop_running=False,
                    next_run_at=None,
                )
            self._persist()

    def _run_once(self) -> None:
        try:
            self._run_cycle()
        finally:
            with self._lock:
                self._state.update(running=False, loop_running=False)
            self._persist()

    def _run_cycle(self) -> None:
        if not self._cycle_guard.acquire(blocking=False):
            return
        try:
            with self._lock:
                self._state.update(
                    training="running",
                    running=True,
                    error=None,
                    next_run_at=None,
                )
                kwargs = dict(self._run_kwargs)
            try:
                engine = self.engine_factory()
                supplemental = os.environ.get("MAXCORE_PARALLEL_TRAINING_PATH", "").strip()
                if supplemental and "supplemental_path" not in kwargs:
                    kwargs["supplemental_path"] = supplemental
                # The curriculum reads a fresh profile, then the last valid
                # profile, then neutral weights. A warming scanner never delays
                # a cycle and never stops the loop.
                report = train_fast(
                    engine=engine, publish_latest=False, **kwargs
                )
                candidate_bpc = (report.get("holdout") or {}).get(
                    "bits_per_character"
                )
                champion_bpc = (self._champion or {}).get(
                    "holdout_bits_per_character"
                )
                candidate_holdout = (report.get("holdout") or {}).get(
                    "fingerprints_sha256"
                )
                champion_holdout = (self._champion or {}).get(
                    "holdout_fingerprint"
                )
                if (
                    candidate_holdout
                    and champion_holdout
                    and candidate_holdout != champion_holdout
                ):
                    # The authored corpus changed, so the old score is not
                    # comparable. Adopt the new run as the fresh baseline.
                    decision = {
                        "promote": True,
                        "reason": "evaluation_basis_changed",
                        "candidate_bits_per_character": candidate_bpc,
                        "champion_bits_per_character": champion_bpc,
                        "required": None,
                        "min_gain": self.min_gain,
                    }
                else:
                    decision = awareness_curriculum.decide_promotion(
                        candidate_bpc, champion_bpc, min_gain=self.min_gain
                    )
                promoted = bool(decision["promote"])
                with self._lock:
                    cycle = int(self._state.get("cycle", 0)) + 1
                adapter_status = None
                if promoted:
                    # Load and verify the candidate before any pointer moves.
                    # A corrupt checkpoint must never become the champion.
                    adapter = FastModelAdapter(Path(report["checkpoint_path"]))
                    adapter_status = adapter.status()
                    self._champion = publish_champion(report, cycle=cycle)
                    if self.on_ready is not None:
                        self.on_ready(report, adapter)
                else:
                    # A rejected candidate changes nothing that is served.
                    adapter_status = self._state.get("adapter_status")
                with self._lock:
                    history = list(self._state.get("history") or [])
                    history.append(
                        {
                            "cycle": cycle,
                            "status": "promoted" if promoted else "candidate_rejected",
                            "run_id": report.get("run_id"),
                            "validation_loss": report.get("validation_loss"),
                            "perplexity": report.get("perplexity"),
                            "holdout_bits_per_character": candidate_bpc,
                            "promoted": promoted,
                            "promotion_reason": decision["reason"],
                            "elapsed_seconds": report.get("elapsed_seconds"),
                            "finished_at": time.time(),
                            "error": None,
                        }
                    )
                    self._state.update(
                        training="trained",
                        running=False,
                        loaded=self._champion is not None,
                        run_id=report["run_id"],
                        finished_at=time.time(),
                        report=report,
                        adapter_status=adapter_status,
                        champion=self._champion_summary(),
                        last_candidate={
                            "run_id": report.get("run_id"),
                            "holdout_bits_per_character": candidate_bpc,
                            "decision": decision,
                            "at": time.time(),
                        },
                        promotions=int(self._state.get("promotions", 0))
                        + (1 if promoted else 0),
                        rejections=int(self._state.get("rejections", 0))
                        + (0 if promoted else 1),
                        error=None,
                        last_error=None,
                        cycle=cycle,
                        history=history[-20:],
                    )
                outcome = "promoted" if promoted else "kept champion"
                print(
                    f"[Fast Model] cycle {cycle} trained "
                    f"run={report['run_id']} ppl={report.get('perplexity')} "
                    f"bpc={candidate_bpc} {outcome}",
                    flush=True,
                )
            except Exception as exc:
                with self._lock:
                    error = f"{type(exc).__name__}: {exc}"
                    history = list(self._state.get("history") or [])
                    history.append(
                        {
                            "cycle": int(self._state.get("cycle", 0)) + 1,
                            "status": "failed",
                            "run_id": None,
                            "validation_loss": None,
                            "perplexity": None,
                            "elapsed_seconds": None,
                            "finished_at": time.time(),
                            "error": error,
                        }
                    )
                    self._state.update(
                        training="failed",
                        running=False,
                        error=error,
                        last_error=error,
                        finished_at=time.time(),
                        cycle=int(self._state.get("cycle", 0)) + 1,
                        history=history[-20:],
                    )
                print(f"[Fast Model] cycle failed: {error}", flush=True)
        finally:
            self._cycle_guard.release()
            self._persist()

    def _state_path(self) -> Path:
        return state_root() / "continuous.json"

    def _persist(self) -> None:
        """Write bounded scheduler state so restarts keep cycle history.

        A dedicated write lock serializes snapshots and file writes. Without
        it, a stop write that captured "sleeping" could land after the loop's
        final "stopped" write.
        """
        try:
            with self._persist_lock:
                with self._lock:
                    payload = {
                        key: self._state.get(key)
                        for key in (
                            "cycle", "training", "continuous", "interval_seconds",
                            "next_run_at", "run_id", "last_error", "history",
                            "champion", "last_candidate", "promotions",
                            "rejections", "min_gain",
                        )
                    }
                    payload["saved_at"] = time.time()
                target = self._state_path()
                fd, temporary = tempfile.mkstemp(prefix=".continuous-", dir=target.parent)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as stream:
                        json.dump(payload, stream, indent=2, sort_keys=True)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(temporary, target)
                    directory_fd = os.open(target.parent, os.O_RDONLY)
                    try:
                        os.fsync(directory_fd)
                    finally:
                        os.close(directory_fd)
                except Exception:
                    try:
                        os.unlink(temporary)
                    except OSError:
                        pass
                    raise
        except Exception as exc:
            print(f"[Fast Model] scheduler state persist failed: {exc}", flush=True)

    def _restore_state(self) -> None:
        try:
            path = self._state_path()
            if path.is_symlink() or not path.is_file():
                return
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return
            history = data.get("history")
            with self._lock:
                self._state.update(
                    cycle=max(0, int(data.get("cycle") or 0)),
                    history=(history[-20:] if isinstance(history, list) else []),
                    last_error=data.get("last_error"),
                    promotions=max(0, int(data.get("promotions") or 0)),
                    rejections=max(0, int(data.get("rejections") or 0)),
                    champion=self._champion_summary(),
                    continuous=bool(self.continuous),
                    interval_seconds=self.interval_seconds,
                )
        except Exception:
            # Corrupt scheduler state must never stop a training run.
            return
