"""One training run of MaxCore's creative model, in a process of its own.

Started by ``ai_model.studio.training``. It needs numpy and nothing else:

1. ``core/train/lessons.mjs`` writes fresh practice pieces and a fixed exam.
2. The model in ``--base`` learns from the pieces. New words get a place of
   their own; everything it already knows stays where it is.
3. The old and the new version sit the same exam. Both are measured exactly as
   they are served: with their numbers rounded to 8 bits.

It prints one JSON object per line. The last one is the report.
"""
from __future__ import annotations

import argparse
import base64
import importlib.util
import json
import math
import os
from pathlib import Path
import time

import numpy as np

HERE = Path(__file__).resolve().parent
GROUPS = ("text", "promo", "chain", "ad", "music", "picture", "photo", "film")


def _net():
    spec = importlib.util.spec_from_file_location("studio_net", HERE / "core/train/net.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_model(path):
    document = json.loads(Path(path).read_text(encoding="utf-8"))
    weights = {}
    for name, (shape, data, scale) in document["w"].items():
        scales = np.frombuffer(base64.b64decode(scale), np.float32)
        kind = np.int16 if len(shape) == 1 else np.int8
        numbers = np.frombuffer(base64.b64decode(data), kind).reshape(shape).astype(np.float32)
        weights[name] = numbers * (scales[:, None] if len(shape) == 2 else scales[0])
    return document, weights


def rounded(weights):
    """The numbers as they are stored: 8 bits per number, one scale per row."""
    stored, served = {}, {}
    encode = lambda array: base64.b64encode(np.ascontiguousarray(array).tobytes()).decode()
    for name, value in weights.items():
        if value.ndim == 2:
            scale = (np.maximum(np.abs(value).max(1), 1e-12) / 127).astype(np.float32)
            numbers = np.round(value / scale[:, None]).astype(np.int8)
            served[name] = numbers.astype(np.float32) * scale[:, None]
        else:
            scale = np.array([max(float(np.abs(value).max()), 1e-12) / 32767], np.float32)
            numbers = np.round(value / scale[0]).astype(np.int16)
            served[name] = numbers.astype(np.float32) * scale[0]
        stored[name] = [list(value.shape), encode(numbers), encode(scale)]
    return stored, served


def packed(pieces):
    """Pieces side by side: what goes in, what should come out, and which places are graded."""
    x = np.zeros((len(pieces), max(len(piece) for piece, _head in pieces) - 1), int)
    y = np.zeros_like(x)
    w = np.zeros(x.shape, np.float32)
    for line, (piece, head) in enumerate(pieces):
        x[line, :len(piece) - 1] = piece[:-1]
        y[line, :len(piece) - 1] = piece[1:]
        # The head says what to make and is given, so it is not graded.
        w[line, head - 1:len(piece) - 1] = 1
    return x, y, w


class Pieces:
    """The practice pieces or the exam, as the lesson builder wrote them."""

    def __init__(self, folder):
        folder = Path(folder)
        self.vocab = json.loads((folder / "vocab.json").read_text(encoding="utf-8"))
        self.about = json.loads((folder / "about.json").read_text(encoding="utf-8"))
        self.tokens = np.fromfile(folder / "tokens.bin", np.uint16)
        self.lengths = np.fromfile(folder / "lengths.bin", np.uint16).astype(int)
        self.heads = np.fromfile(folder / "heads.bin", np.uint8).astype(int)
        self.starts = np.concatenate([[0], np.cumsum(self.lengths)[:-1]])

    def __len__(self):
        return len(self.lengths)

    def piece(self, i):
        return self.tokens[self.starts[i]:self.starts[i] + self.lengths[i]].astype(int), self.heads[i]

    def head(self, i):
        return tuple(self.tokens[self.starts[i]:self.starts[i] + self.heads[i]].tolist())

    def batch(self, rows):
        return packed([self.piece(i) for i in rows])

    def group(self, i):
        kind, work = (self.vocab[self.tokens[self.starts[i] + k]] for k in (1, 2))
        # Whole scripts are what MaxCore asks for most, campaign posts follow each other and ads keep to an angle:
        # each counts as a kind of its own.
        return {"@promo": "promo", "@chain": "chain", "@paid": "ad"}.get(work, kind)


def exam(net, weights, pieces, layers, heads, lettering):
    """How surprised the model is by pieces it has never practised, per kind of work."""
    order = np.argsort(pieces.lengths)
    names = np.array([pieces.group(i) for i in range(len(pieces))])
    loss, count, letters = ({g: 0.0 for g in GROUPS} for _ in range(3))
    for group in GROUPS:
        rows = order[names[order] == group]
        for at in range(0, len(rows), 64):
            x, y, w = pieces.batch(rows[at:at + 64])
            value, _ = net.step(weights, x, y, w, layers, heads, False)
            loss[group] += float(value) * float(w.sum())
            count[group] += float(w.sum())
            letters[group] += float((lettering[y] * w).sum())
    total, tokens, size = sum(loss.values()), sum(count.values()), sum(letters.values())
    return {
        "records": len(pieces), "tokens": int(tokens), "characters": int(size),
        "negative_log_likelihood": round(total, 3),
        "loss": round(total / max(tokens, 1), 5),
        "bits_per_character": round(total / math.log(2) / max(size, 1), 6),
        "by_kind": {g: round(loss[g] / count[g], 5) for g in GROUPS if count[g]},
    }


def main(argv=None):
    parser = argparse.ArgumentParser()
    for name in ("base", "practice", "exam", "out"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--own", default="")
    parser.add_argument("--steps", type=int, default=300)
    parser.add_argument("--batch", type=int, default=48)
    parser.add_argument("--rate", type=float, default=1e-3)
    parser.add_argument("--seed", type=int, default=5)
    options = parser.parse_args(argv)
    say = lambda **values: print(json.dumps(values), flush=True)

    net, started, parent = _net(), time.time(), os.getppid()
    document, weights = read_model(options.base)
    practice, test = Pieces(options.practice), Pieces(options.exam)
    if practice.vocab[:len(test.vocab)] != test.vocab or test.vocab[:len(document["vocab"])] != document["vocab"]:
        raise SystemExit("The word lists of the lessons do not continue the model's own word list")
    layers, heads = document["L"], document["H"]
    longest = max(int(practice.lengths.max()), int(test.lengths.max()))
    if longest > document["T"]:
        raise SystemExit("A lesson is longer than the model can hold")
    rng = np.random.default_rng(options.seed)
    known = weights["E"]
    fresh = len(practice.vocab) - len(known)
    if fresh:
        # A new word starts as a faint average word and grows from there.
        new = known.mean(0) + rng.normal(0, float(known.std()) * 0.25, (fresh, known.shape[1]))
        weights["E"] = np.concatenate([known, new.astype(np.float32)])
    lettering = np.array([len(word) + 1 for word in practice.vocab], np.float32)
    before = exam(net, weights, test, layers, heads, lettering)
    own = Pieces(options.own) if options.own else None
    if own is not None and own.vocab != practice.vocab:
        raise SystemExit("The owner's pieces use another word list")
    own_before = exam(net, weights, own, layers, heads, lettering)["loss"] if own else None
    say(stage="examined", loss=before["loss"], new_words=fresh, pieces=len(practice))

    order = np.argsort(practice.lengths + rng.random(len(practice)))
    chunks = [order[i:i + options.batch] for i in range(0, len(order), options.batch)]
    # The owner's own texts get a fixed share of every batch, however large the pile of lessons is. As many known
    # pieces for the same request sit beside them, so that new lines join the old ones and do not replace them.
    share = min(options.batch // 8, max(1, math.ceil(len(own) / 24))) if own else 0
    twins = {}
    if share:
        wanted = {own.head(i) for i in range(len(own))}
        for i in range(len(practice)):
            head = practice.head(i)
            if head in wanted:
                twins.setdefault(head, []).append(i)

    def lesson():
        rows = chunks[rng.integers(len(chunks))]
        if not share:
            return practice.batch(rows)
        pieces = [practice.piece(i) for i in rows[:max(1, len(rows) - 2 * share)]]
        for i in rng.integers(len(own), size=share):
            known = twins.get(own.head(i))
            pieces.append(own.piece(i))
            if known:
                pieces.append(practice.piece(known[rng.integers(len(known))]))
        return packed(pieces)

    momentum = {k: np.zeros_like(v) for k, v in weights.items()}
    spread = {k: np.zeros_like(v) for k, v in weights.items()}
    recent, trained = [], 0
    for step in range(1, options.steps + 1):
        x, y, w = lesson()
        loss, gradient = net.step(weights, x, y, w, layers, heads)
        if not math.isfinite(float(loss)):
            raise SystemExit("Training became unstable; nothing was kept")
        warm = min(1.0, step / max(1, min(50, options.steps // 5)))
        rate = options.rate * warm * (0.05 + 0.475 * (1 + math.cos(math.pi * step / options.steps)))
        size = math.sqrt(sum(float((g * g).sum()) for g in gradient.values()))
        clip = min(1.0, 1 / (size + 1e-6))
        for name, value in weights.items():
            g = gradient[name] * clip
            momentum[name] = 0.9 * momentum[name] + 0.1 * g
            spread[name] = 0.99 * spread[name] + 0.01 * g * g
            change = momentum[name] / (1 - 0.9 ** step) / (np.sqrt(spread[name] / (1 - 0.99 ** step)) + 1e-8)
            weights[name] = value - rate * (change + (0.01 * value if value.ndim == 2 else 0))
        recent, trained = (recent + [float(loss)])[-50:], trained + int(w.sum())
        if step % 25 == 0 or step == options.steps:
            if os.getppid() != parent:
                raise SystemExit("The server that started this run is gone")
            say(stage="training", step=step, steps=options.steps, loss=round(sum(recent) / len(recent), 4),
                elapsed=round(time.time() - started, 1))

    stored, served = rounded(weights)
    after = exam(net, served, test, layers, heads, lettering)
    out = Path(options.out)
    out.write_text(json.dumps({**{k: document[k] for k in "dHLFT"}, "vocab": practice.vocab, "w": stored}),
                   encoding="utf-8")
    own_after = exam(net, served, own, layers, heads, lettering)["loss"] if own else None
    say(stage="done", before=before, after=after, own_before=own_before, own_after=own_after, new_words=fresh, steps=options.steps,
        pieces=len(practice), trained_tokens=trained, own_pieces=len(own) if own else 0,
        parameters=int(sum(v.size for v in weights.values())), elapsed=round(time.time() - started, 1))


if __name__ == "__main__":
    main()
