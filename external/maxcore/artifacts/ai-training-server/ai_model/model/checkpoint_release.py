"""Verify the imported inference checkpoint; never train or invent replacement weights."""
import hashlib
import json
from pathlib import Path


class CheckpointUnavailable(RuntimeError):
    pass


def _digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare_checkpoint(weights_dir, *, supplied_path=None):
    weights = Path(weights_dir)
    manifest = json.loads((weights / "model.release.json").read_text())
    prefix = "external/maxcore/artifacts/ai-training-server/ai_model/weights/"
    digest = manifest.get("sha256", "")
    size = manifest.get("bytes")
    if (manifest.get("schemaVersion") != 2
            or manifest.get("path") != prefix + "model.pt"
            or manifest.get("capability") != "numerical-inference"
            or manifest.get("qualityClaim") != "not-evaluated"
            or not isinstance(size, int) or isinstance(size, bool) or size <= 0
            or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest)):
        raise ValueError("Invalid inference checkpoint release manifest")

    def verify(path):
        if path.is_symlink() or not path.is_file():
            raise ValueError("Checkpoint must be a regular file, not a symlink")
        if path.stat().st_size != size or _digest(path) != digest:
            raise ValueError("Checkpoint size/SHA-256 does not match the pinned release")
        return path

    if supplied_path:
        return verify(Path(supplied_path))
    target = weights / "model.pt"
    if target.exists() or target.is_symlink():
        return verify(target)
    raise CheckpointUnavailable(
        "Inference checkpoint bytes are unavailable. Set MAXCORE_CHECKPOINT_PATH "
        "to an existing copy that matches model.release.json, or place the imported "
        "model at external/maxcore/artifacts/ai-training-server/ai_model/weights/model.pt."
    )


if __name__ == "__main__":
    import argparse
    import sys
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--weights-dir", type=Path,
                        default=Path(__file__).resolve().parents[1] / "weights")
    parser.add_argument("--checkpoint", default=None)
    args = parser.parse_args()
    try:
        print(f"Verified inference checkpoint: {prepare_checkpoint(args.weights_dir, supplied_path=args.checkpoint)}")
    except (OSError, ValueError, CheckpointUnavailable) as exc:
        print(f"Checkpoint preparation failed: {exc}", file=sys.stderr)
        sys.exit(1)
