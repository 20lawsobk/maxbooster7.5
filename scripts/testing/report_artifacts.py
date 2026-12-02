"""Read and archive the two large generated repository reports."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
NODE_STORE = ROOT / "scripts/testing/report-artifact-storage.mjs"
POINTER_MARKER = b'"$maxboosterArtifact"'
MAX_POINTER_BYTES = 16 * 1024


def _is_pointer(path: Path) -> bool:
    if path.stat().st_size > MAX_POINTER_BYTES:
        return False
    raw = path.read_bytes()
    if POINTER_MARKER not in raw:
        return False
    try:
        parsed = json.loads(raw)
        return isinstance(parsed, dict) and "$maxboosterArtifact" in parsed
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError("Report artifact pointer is malformed")


def read_bytes(path: Path) -> bytes:
    path = Path(path)
    if not _is_pointer(path):
        return path.read_bytes()
    result = subprocess.run(
        ["node", str(NODE_STORE), "read", str(path.resolve())],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(f"Private App Storage report read failed (exit {result.returncode})")
    return result.stdout


def sha256(path: Path) -> str:
    path = Path(path)
    if _is_pointer(path):
        return hashlib.sha256(read_bytes(path)).hexdigest()
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def archive(path: Path) -> dict:
    result = subprocess.run(
        ["node", str(NODE_STORE), "archive", str(Path(path).resolve())],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(f"Private App Storage report archive failed (exit {result.returncode})")
    try:
        receipt = json.loads(result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("Private App Storage returned an invalid report receipt") from error
    return receipt
