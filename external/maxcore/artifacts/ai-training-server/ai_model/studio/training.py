"""MaxCore's training system, teaching the creative model.

A cycle: gather material, practise, sit the exam, and only then serve. What the
model may learn from is decided here:

* MaxCore's own lessons, weighted by what live awareness reports (numbers only,
  never somebody else's text);
* texts that the owner approved for training, with their signed receipt.

Customers' texts, songs and results never enter a cycle.
"""
from __future__ import annotations

import base64
from collections import Counter
from dataclasses import dataclass, field
import gzip
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Optional
import uuid

from ai_model.training import awareness_curriculum
from ai_model.training.continuous import ContinuousTrainService
from ai_model.training.storage import training_root

from . import SHIPPED
from .engine import _cores, node_binary
from .model import StudioModel, fingerprint

logger = logging.getLogger("maxcore.studio")
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STORED = "mb:maxcore:studio:champion:v1"
REFRESH_SECONDS = 86400
RUN_LIMIT_SECONDS = 4 * 3600
KEEP_RUNS = 3
# Size of the exam: about 3,500 pieces that are never practised.
EXAM = 0.012
# A version may not get noticeably worse at one kind of work to get better at another.
WORST_LOSS = 1.03
_WORD = re.compile(r"\{[A-Z]\}|[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*|\n|[.,!?:;\"]")


def state_directory() -> Path:
    configured = os.environ.get("MAXCORE_STUDIO_DIR", "").strip()
    if configured:
        folder = Path(configured)
        if not folder.is_absolute():
            raise ValueError("MAXCORE_STUDIO_DIR must be an absolute path")
    elif os.environ.get("MAXCORE_MODEL_STATE_DIR"):
        folder = training_root(ROOT) / "studio_models"
    else:
        folder = Path.home() / ".local" / "state" / "maxcore" / "studio_models"
    if folder.is_symlink() or folder.resolve() != folder.absolute():
        raise ValueError("The creative model's folder cannot contain links")
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    return folder


def _write(path: Path, value: Any) -> None:
    handle, temporary = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(value, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _read(path: Path) -> Optional[dict]:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


# ── Versions ─────────────────────────────────────────────────────────────────

def _storage():
    try:
        from storage_client import get_storage
        storage = get_storage()
        return storage if storage is not None and storage.is_available else None
    except Exception:
        return None


def _restore() -> Optional[dict]:
    """A new machine begins with an empty disk; the learned version comes back from storage."""
    storage = _storage()
    if storage is None:
        return None
    try:
        kept = storage.get(STORED)
        kept = json.loads(kept) if isinstance(kept, str) else kept
        if not isinstance(kept, dict) or kept.get("schema") != 1:
            return None
        raw = gzip.decompress(base64.b64decode(kept["model"]))
        if hashlib.sha256(raw).hexdigest() != kept["checkpoint_sha256"]:
            return None
        folder = state_directory() / "runs" / str(kept["run_id"])
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        (folder / "model.json").write_bytes(raw)
        _write(folder / "report.json", kept.get("report") or {})
        champion = {**kept["champion"], "checkpoint": str(folder / "model.json"), "report": str(folder / "report.json")}
        _write(state_directory() / "champion.json", champion)
        return champion
    except Exception as exc:
        logger.warning("[Studio] the kept version could not be restored: %s", type(exc).__name__)
        return None


def load_champion() -> Optional[dict]:
    """The version that training chose, if it still descends from the model in this release."""
    champion = _read(state_directory() / "champion.json") or _restore()
    if not champion or champion.get("schema") != 1:
        return None
    try:
        checkpoint = Path(champion["checkpoint"])
        inside = state_directory() in checkpoint.parents and not checkpoint.is_symlink()
        # A new release that ships another model is the owner's choice; training goes on from there.
        if not inside or champion.get("shipped_sha256") != fingerprint(SHIPPED):
            return None
        return champion if fingerprint(checkpoint) == champion["checkpoint_sha256"] else None
    except (KeyError, OSError):
        return None


def known_checkpoints() -> set:
    versions = _read(state_directory() / "versions.json") or {}
    return {fingerprint(SHIPPED), *(versions.get("checkpoints") or [])}


def best_model() -> StudioModel:
    """The version to serve: the trained champion, else the one that came with MaxCore."""
    champion = load_champion()
    if champion:
        try:
            return StudioModel(champion["checkpoint"], _read(Path(champion["report"])) or {"run_id": champion["run_id"]})
        except (OSError, ValueError, KeyError) as exc:
            logger.warning("[Studio] champion could not be loaded, serving the shipped model: %s", exc)
    return StudioModel(SHIPPED)


def publish(report: dict, cycle: Optional[int] = None) -> dict:
    folder = state_directory()
    checkpoint = Path(report["checkpoint_path"])
    champion = {
        "schema": 1, "run_id": report["run_id"], "checkpoint": str(checkpoint),
        "report": str(checkpoint.parent / "report.json"), "checkpoint_sha256": report["checkpoint_sha256"],
        "shipped_sha256": fingerprint(SHIPPED), "promoted_at": time.time(), "cycle": cycle,
        "holdout_bits_per_character": report["holdout"]["bits_per_character"],
        "awareness_snapshot_id": (report.get("awareness") or {}).get("snapshot_id"),
    }
    versions = (_read(folder / "versions.json") or {}).get("checkpoints") or []
    _write(folder / "versions.json", {"checkpoints": [*versions, report["checkpoint_sha256"]][-200:]})
    _write(folder / "champion.json", champion)
    storage = _storage()
    kept = False
    if storage is not None:
        try:
            packed = base64.b64encode(gzip.compress(checkpoint.read_bytes(), 9, mtime=0)).decode("ascii")
            kept = storage.set(STORED, json.dumps({
                "schema": 1, "run_id": report["run_id"], "checkpoint_sha256": report["checkpoint_sha256"],
                "champion": champion, "report": report, "model": packed})) is True
        except Exception as exc:
            logger.warning("[Studio] version kept on this machine only: %s", type(exc).__name__)
    champion["kept_in_storage"] = kept
    _tidy(folder, report["run_id"])
    return champion


def _tidy(folder: Path, current: str) -> None:
    runs = sorted((p for p in (folder / "runs").glob("*") if p.is_dir() and p.name != current),
                  key=lambda p: p.stat().st_mtime, reverse=True)
    for old in runs[KEEP_RUNS:]:
        shutil.rmtree(old, ignore_errors=True)


# ── Material ─────────────────────────────────────────────────────────────────

def lesson_weights(profile: dict) -> dict:
    """More practice where live awareness sees more going on. Counts only, no text."""
    return {k: round(float(v), 2) for k, v in awareness_curriculum.domain_weights(profile).items()}


def _kind_of(record: dict) -> str:
    source = str(record.get("source") or "").lower()
    if "lyric" in source or "daw" in source:
        return "songverse"
    if "ad" in re.split(r"[^a-z]+", source) or "ads" in source:
        return "ad"
    return "post" if "script" in source else "caption"


# Numbers, prizes and "out now" are true for one song on one day. Nobody else's post may repeat them.
_ONLY_THE_ARTIST_KNOWS = re.compile(r"\d|\b(?:out now|just dropped|sold[- ]out|award|billboard|grammy|link in)\b", re.I)


def own_lines(records: list, known: Optional[set] = None, vocabulary: Optional[set] = None) -> list[str]:
    """The owner's approved texts as lessons, without what belongs to one song or one person.

    Texts that this model wrote itself teach it nothing. A word it does not know (a street, a friend's name) is
    learned when it comes up in three texts or more; until then the texts that need it are left out.
    """
    lines, seen, told = [], set(), {}
    for record in records:
        text = re.sub(r"https?://\S+|[#@]\w+", " ", str(record.get("text") or ""))
        text = re.sub(r"[ \t]+", " ", re.sub(r"\s*\n\s*", " / ", text.strip())).strip(" /")
        words = [w for w in _WORD.findall(text) if w != "\n"]
        if (not 6 <= len(words) <= 110 or not text.isascii() or text.lower() in seen
                or _ONLY_THE_ARTIST_KNOWS.search(text)):
            continue
        if known:
            grams = [tuple(w.lower() for w in words[i:i + 4]) for i in range(len(words) - 3)]
            if sum(g in known for g in grams) > len(grams) * 0.5:
                continue
        seen.add(text.lower())
        told[text] = (_kind_of(record), {w.lower() for w in words if w[0].isalpha()} - (vocabulary or set()))
    often = Counter(word for _kind, new in told.values() for word in new)
    for text, (kind, new) in told.items():
        if vocabulary is not None and any(often[word] < 3 for word in new):
            continue
        lines.append(f"{kind} sound plain: {text}")
        # Said in at least three sentences it is a whole script: an opening, a body and a request to the reader.
        parts = [part.strip(" /") for part in re.split(r"(?<=[.!?])\s+(?:/\s*)?|\s+/\s+", text) if part.strip(" /")]
        if len(parts) >= 3 and kind != "songverse":
            lines.append(f"promo sound plain: {parts[0]} / {' '.join(parts[1:-1])} / {parts[-1]}")
    return sorted(lines)


def owner_records() -> list:
    storage = _storage()
    if storage is None:
        return []
    try:
        from ai_model.training.internal_training_sources import _owner_records
        return _owner_records(storage)
    except Exception as exc:
        logger.warning("[Studio] owner's texts unavailable for this cycle: %s", type(exc).__name__)
        return []


def _own_phrases(folder: Path) -> set:
    """Every run of four words in the lessons, to recognise the model's own style."""
    import numpy as np
    vocab = [w.lower() for w in json.loads((folder / "vocab.json").read_text(encoding="utf-8"))]
    tokens = np.fromfile(folder / "tokens.bin", np.uint16)
    return {tuple(vocab[t] for t in tokens[i:i + 4]) for i in range(len(tokens) - 3)}


def _lessons(out: Path, *, vocab: Path, seed: str, much: float, scripts: float = 1.0, campaigns: float = 1.0,
             ads: float = 1.0, photographs: float = 1.0, spots: float = 1.0, weights: Optional[dict] = None, mine: Optional[Path] = None) -> dict:
    node = node_binary()
    if not node:
        raise RuntimeError("Node.js is needed to write the lessons")
    # The server's own Node settings (a small heap for its helpers) reach this process too; the lessons of a whole
    # cycle need more than that, so the writer is given what it needs: measured at 0.2 GB for a fifth and 0.8 GB for all.
    heap = int(512 + 1024 * max(0.0, min(1.0, float(much))))
    command = [node, f"--max-old-space-size={heap}", str(HERE / "core/train/lessons.mjs"), f"--out={out}", f"--vocab={vocab}", f"--seed={seed}",
               f"--much={much}", f"--promo={scripts}", f"--chain={campaigns}", f"--paid={ads}", f"--photo={photographs}", f"--spot={spots}",
               f"--mine={mine or out / 'none'}"]
    if weights:
        command.append(f"--weights={json.dumps(weights)}")
    done = subprocess.run(command, capture_output=True, text=True, timeout=600)
    if done.returncode in (-signal.SIGTERM, -signal.SIGINT):
        # The server is stopping and ends its helpers with it. That is no failure of the lessons.
        raise Stopped("The server stopped while the lessons were being written")
    if done.returncode:
        # A crashed Node prints its native stack last; the line that says why comes before it.
        said = done.stderr.strip()
        why = next((line.strip() for line in said.splitlines()
                    if "FATAL" in line or "Error" in line or "error:" in line.lower()), "")
        raise RuntimeError(f"The lessons could not be written (exit {done.returncode}): "
                           f"{why[:300] or said[-300:]}")
    return json.loads((out / "about.json").read_text(encoding="utf-8"))


def _material_hash(weights: dict, lines: list[str]) -> str:
    digest = hashlib.sha256(json.dumps([weights, lines], sort_keys=True).encode())
    for lesson in sorted((HERE / "core/lessons").iterdir()):
        if lesson.is_file():
            digest.update(lesson.read_bytes())
    return digest.hexdigest()


def train_cores() -> int:
    """Cores a training run uses. Half of them unless MAXCORE_STUDIO_TRAIN_CORES says otherwise; the run has low priority,
    so the server keeps the right of way. The trained model is the same on any number of cores, only sooner."""
    try:
        asked = int(os.environ.get("MAXCORE_STUDIO_TRAIN_CORES", "") or 0)
    except ValueError:
        asked = 0
    return max(1, min(_cores(), asked or _cores() // 2))


class Stopped(RuntimeError):
    """The operator or a shutdown ended a run. That is no failure of the model."""


# ── A cycle ──────────────────────────────────────────────────────────────────

def _practise(command: list[str], *, stop: threading.Event, tell) -> dict:
    """Run the training process beside the server: low priority, few cores, and it ends when asked."""
    # One thread per core in use: the run itself deals every batch out over its cores (train_run.py --workers).
    env = {**os.environ, **{name: "1" for name in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS")}}
    if "--workers" not in command:
        command = [*command, "--workers", str(train_cores())]
    if shutil.which("nice"):
        command = ["nice", "-n", "15", *command]
    with tempfile.TemporaryFile() as errors:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors, text=True, env=env)
        ended = threading.Event()

        def watch():
            limit = time.monotonic() + RUN_LIMIT_SECONDS
            while not ended.wait(1):
                if stop.is_set() or time.monotonic() > limit:
                    child.kill()
                    return

        threading.Thread(target=watch, name="studio-training-watch", daemon=True).start()
        last = {}
        try:
            for line in child.stdout:
                try:
                    last = json.loads(line)
                except ValueError:
                    continue
                tell(last)
            code = child.wait()
        finally:
            ended.set()
            if child.poll() is None:
                child.kill()
                child.wait()
        if stop.is_set():
            raise Stopped("Training was stopped")
        if code or last.get("stage") != "done":
            errors.seek(0)
            raise RuntimeError(f"Training ended early: {errors.read().decode('utf-8', 'replace').strip()[-300:] or code}")
        return last


def train_studio(*, engine=None, steps: int = 300, max_records: int = 2000, epochs: int = 2, max_len: int = 192,
                 force: bool = False, records: Optional[list] = None, stop: Optional[threading.Event] = None,
                 tell=lambda _progress: None) -> Optional[dict]:
    """One candidate version and its exam. None when nothing changed since the last cycle.

    ``max_records`` (practice pieces, in hundreds) and ``epochs`` size the pile of
    pieces to draw from. The model's shape fixes the length of a piece.
    """
    if not 20 <= int(steps) <= 20000:
        raise ValueError("Training steps must be in 20..20000")
    started, folder = time.time(), state_directory()
    base = best_model()
    profile = awareness_curriculum.read_profile(engine, persist=False)
    weights = lesson_weights(profile)
    run = f"studio-{uuid.uuid4().hex}"
    out = folder / "runs" / run
    out.mkdir(parents=True, mode=0o700)
    done = False
    try:
        with tempfile.TemporaryDirectory(prefix="studio-lessons-") as temporary:
            desk = Path(temporary)
            _lessons(desk / "exam", vocab=base.path, seed="exam", much=EXAM)
            lines = own_lines(owner_records() if records is None else records, _own_phrases(desk / "exam"),
                              {word.lower() for word in base.tokenizer.vocab})
            material = _material_hash(weights, lines)
            state = _read(folder / "material.json") or {}
            if (not force and state.get("material") == material
                    and time.time() - float(state.get("trained_at") or 0) < REFRESH_SECONDS):
                return None
            much = max(0.05, min(1.0, int(max_records) * int(epochs) / 20000))
            words = desk / "exam" / "vocab.json"
            if lines:
                (desk / "mine").mkdir()
                (desk / "mine" / "owner.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
                _lessons(desk / "own-words", vocab=words, seed="own", much=0, mine=desk / "mine")
                words = desk / "own-words" / "vocab.json"
            about = _lessons(desk / "practice", vocab=words, seed=run, much=much, scripts=1.3, campaigns=1.5, ads=1.5,
                             photographs=1.5, spots=1.5, weights=weights,
                             mine=desk / "mine" if lines else None)
            words = desk / "practice" / "vocab.json"
            command = [sys.executable, str(HERE / "train_run.py"), "--base", str(base.path), "--practice", str(desk / "practice"),
                       "--exam", str(desk / "exam"), "--out", str(out / "model.json"), "--steps", str(int(steps)),
                       "--seed", str(int(run[-8:], 16))]
            if lines:
                _lessons(desk / "own", vocab=words, seed="own", much=0, mine=desk / "mine")
                command += ["--own", str(desk / "own")]
            result = _practise(command, stop=stop or threading.Event(), tell=tell)
        after, before = result["after"], result["before"]
        report = {
            "schema": 1, "run_id": run, "architecture": "maxcore-studio-transformer", "operational_only": True,
            "backend_scope": "numpy", "quality_scope": "frozen_authored_holdout", "steps": result["steps"], "epochs": epochs,
            "records": result["pieces"], "supplemental_records": len(lines), "trained_tokens": result["trained_tokens"],
            "new_words": result["new_words"], "parameters": result["parameters"],
            "validation_loss": after["loss"], "perplexity": round(math.exp(min(20, after["loss"])), 4),
            "elapsed_seconds": round(time.time() - started, 1), "started_at": started, "finished_at": time.time(),
            "checkpoint_path": str(out / "model.json"), "checkpoint_sha256": fingerprint(out / "model.json"), "destination": str(out),
            "learned_from": base.checkpoint_sha256, "material": material,
            "awareness": {"snapshot_id": profile.get("snapshot_id"), "collected_at": profile.get("collected_at"),
                          "ready": profile.get("snapshot_id") is not None, "profile_source": profile.get("source")},
            "curriculum": {"policy": "awareness-lesson-weights-v1", "weights": weights, "pieces": about["pieces"],
                           "owner_pieces": len(lines), "customer_pieces": 0},
            "holdout": {**after, "policy": "frozen-lesson-exam-v1", "fingerprints_sha256": hashlib.sha256(b"exam").hexdigest()},
            "champion_holdout": before, "owner_loss": [result.get("own_before"), result.get("own_after")],
            "trained_checkpoint_loaded": False,
        }
        _write(out / "report.json", report)
        done = True
        return report
    finally:
        if not done:
            shutil.rmtree(out, ignore_errors=True)


def judge(report: dict, min_gain: float) -> dict:
    """Serve a candidate only if it is better, and not worse at any kind of work."""
    before, after = report["champion_holdout"], report["holdout"]
    own_before, own_after = report.get("owner_loss") or (None, None)
    worse = sorted(kind for kind, loss in after["by_kind"].items()
                   if kind in before["by_kind"] and loss > before["by_kind"][kind] * WORST_LOSS)
    gain = 1 - after["loss"] / before["loss"]
    own_gain = 1 - own_after / own_before if own_before and own_after is not None else 0.0
    if worse:
        promote, reason = False, "worse_at_" + "_and_".join(worse)
    elif own_gain >= 0.1:
        promote, reason = True, "learned_the_owners_texts"
    elif gain >= min_gain:
        promote, reason = True, "won_on_the_exam"
    else:
        promote, reason = False, "no_clear_gain"
    return {"promote": promote, "reason": reason, "gain": round(gain, 5), "owner_gain": round(own_gain, 5), "min_gain": min_gain,
            "candidate_bits_per_character": after["bits_per_character"], "champion_bits_per_character": before["bits_per_character"]}


@dataclass
class StudioTrainService(ContinuousTrainService):
    """MaxCore's continuous training loop around the creative model."""

    label = "Creative Model"
    thread_name = "creative-model-trainer"
    _force: bool = field(default=False, repr=False)

    def start(self, **options) -> dict:
        # An operator's request trains now, also when nothing changed.
        self._force = bool(options.pop("force", False)) or self._thread is not None
        return super().start(**options)

    def state_directory(self) -> Path:
        return state_directory()

    def load_champion(self) -> Optional[dict]:
        return load_champion()

    def _progress(self, progress: dict) -> None:
        with self._lock:
            self._state["progress"] = progress

    def train(self, engine: Any, options: dict) -> Optional[dict]:
        force, self._force = self._force, False
        try:
            report = train_studio(engine=engine, force=force, stop=self._stop, tell=self._progress, **options)
        except Stopped:
            return None
        if report is not None:
            _write(state_directory() / "material.json", {"material": report["material"], "trained_at": time.time()})
        return report

    def decide(self, report: dict) -> dict:
        return judge(report, self.min_gain)

    def load_adapter(self, report: dict) -> StudioModel:
        model = StudioModel(report["checkpoint_path"], report)
        model.check()
        return model

    def publish(self, report: dict, cycle: int) -> dict:
        return publish(report, cycle)
