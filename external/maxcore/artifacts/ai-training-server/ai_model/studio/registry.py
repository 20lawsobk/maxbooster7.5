"""One place for the models: what serves each kind of work, and how a model you trained yourself takes one over.

Everything MaxCore makes comes from models that lie on this server. Built in are the creative model (words, pictures, films, clips,
songs), three recorded voices and a recorded band. What they cannot do (a voice in another language, a translation, pictures and
clips of any subject, a singer) is left open here, each with what a model for it would have to be trained on.

A model you trained takes over one of those kinds of work when it is registered. It is a folder on this server:

    <models>/<name>/model.json
        {"name": "anna-de", "version": "1", "capability": "speech", "languages": ["de"],
         "made_by": "first-party", "runs": ["python3", "speak.py"],
         "trained_on": [{"what": "2 h of my own reading", "rights": "own"}],
         "files": {"speak.py": "<sha256>", "weights.bin": "<sha256>"}}

Only first-party models are taken: the manifest says who made the model and what it was trained on, with the right to each part,
and every file is listed with its hash. The registry cannot look inside a model, so it takes the manifest's word for where the
model came from; what it checks itself is that nothing changed since (the hashes), that the model runs from its own folder and that
its command names no address outside this server. A model is asked with one request on its standard input and answers with one
line of JSON; a file it makes goes where the request's ``out`` says. Registering is the administrator's.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from typing import Optional

logger = logging.getLogger("maxcore.studio")

FOLDER = "MAXCORE_STUDIO_MODELS_DIR"
CAPABILITIES = ("speech", "translate", "picture", "clip", "singing")
RIGHTS = ("own", "cc0", "public-domain", "licensed", "consented")
RUNNERS = ("python3", "node")
_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$")
_LOCK = threading.Lock()

# What is built in, in words a list can show. The numbers are read where they can be (see ``listing``).
BUILT_IN = {
    "words": "Scripts, captions, ad copy and song words, in English. Invents no fact the brief does not give.",
    "picture": "Photographs of things in rooms and painted places, calculated by the model's own camera. No people, no animals.",
    "film": "Finished films from one sentence, a template, your song, your footage or an edited timeline.",
    "clip": "One shot with its sound: from a sentence, a picture, two pictures, or an earlier clip made longer.",
    "song": "Songs in 45 styles, with a recorded band (nine instruments, CC0 recordings) or the synthesizer, and stems.",
    "speech": "Three recorded voices (CC0 recordings), English only, and a voice of your own built from your recordings.",
}
# What no model here does, and what a model for it would have to learn from. This is the path, not a promise.
OPEN = {
    "speech": "A voice in another language: about two hours of one consenting speaker reading known text, per language.",
    "translate": "Text into another language: millions of sentence pairs that may be used for it, per pair of languages.",
    "picture": "People, animals, any subject: tens of millions of pictures with captions, each cleared for training, and weeks on many GPUs.",
    "clip": "Filmed-looking moving pictures of any subject: millions of cleared clips with captions, and months on many GPUs.",
    "singing": "A singer that sounds human: tens of hours of singing with its words and notes, from singers who agreed to it.",
}


class Refused(ValueError):
    """A model that is not taken, with why."""


def folder() -> Path:
    configured = os.environ.get(FOLDER, "").strip()
    if configured:
        path = Path(configured)
        if not path.is_absolute():
            raise ValueError(f"{FOLDER} must be an absolute path")
    else:
        from .training import state_directory
        path = state_directory() / "registered-models"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _sha(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _inside(base: Path, name: str) -> Path:
    """The file of this name in the folder; a name that leads out of it is refused."""
    if not isinstance(name, str) or not name or name.startswith(("/", "\\")) or "\\" in name or any(part in ("", ".", "..") for part in name.split("/")):
        raise Refused(f"{name!r} is not a file of the model's own folder")
    path = (base / name).resolve()
    if base.resolve() not in path.parents or path.is_symlink() or not path.is_file():
        raise Refused(f"{name!r} is not a file of the model's own folder")
    return path


def read(source) -> dict:
    """The manifest of a model folder, checked. Says what is wrong with it otherwise."""
    base = Path(source)
    try:
        told = json.loads((base / "model.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise Refused("no model.json that can be read") from None
    if not isinstance(told, dict):
        raise Refused("model.json is not an object")
    name, capability = str(told.get("name") or ""), told.get("capability")
    if not _NAME.match(name):
        raise Refused("name: 3 to 40 small letters, digits and hyphens")
    if capability not in CAPABILITIES:
        raise Refused(f"capability is one of: {', '.join(CAPABILITIES)}")
    if told.get("made_by") != "first-party":
        raise Refused('only models you trained yourself are taken: made_by must be "first-party"')
    trained = told.get("trained_on")
    if not isinstance(trained, list) or not trained:
        raise Refused("trained_on: say what the model was trained on, with the right to each part")
    for part in trained:
        if not isinstance(part, dict) or not str(part.get("what") or "").strip() or part.get("rights") not in RIGHTS:
            raise Refused(f"trained_on: every part needs what it is and the right to it ({', '.join(RIGHTS)})")
    runs = told.get("runs")
    if not isinstance(runs, list) or len(runs) < 2 or runs[0] not in RUNNERS or not all(isinstance(part, str) and len(part) < 200 for part in runs):
        raise Refused(f"runs: a command that begins with {' or '.join(RUNNERS)} and names a file of the model's folder")
    if any("://" in part for part in runs):
        raise Refused("runs: a model runs on this server and names no address")
    _inside(base, runs[1])
    files = told.get("files")
    if not isinstance(files, dict) or not files or len(files) > 400:
        raise Refused("files: every file of the model with its SHA-256")
    for file, wanted in files.items():
        if _sha(_inside(base, file)) != str(wanted).lower():
            raise Refused(f"{file} is not the file its hash names")
    if runs[1] not in files:
        raise Refused("runs: the file it runs must be among the model's files")
    languages = [str(code).lower()[:12] for code in told.get("languages") or [] if re.fullmatch(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?", str(code))]
    if capability in ("speech", "translate") and not languages:
        raise Refused("languages: which ones the model speaks (de, es, pt-BR ...)")
    return {"name": name, "version": str(told.get("version") or "1")[:20], "capability": capability, "languages": languages,
            "runs": runs, "trained_on": [{"what": str(part["what"])[:200], "rights": part["rights"], **({"note": str(part["note"])[:200]} if part.get("note") else {})}
                                         for part in trained][:20],
            "files": {file: str(wanted).lower() for file, wanted in files.items()}, "says": str(told.get("says") or "")[:300]}


def _state(where: Path) -> dict:
    try:
        state = json.loads((where / "registry.json").read_text(encoding="utf-8"))
        return state if isinstance(state, dict) and isinstance(state.get("models"), dict) else {"models": {}, "active": {}}
    except (OSError, ValueError):
        return {"models": {}, "active": {}}


def _save(where: Path, state: dict) -> None:
    temp = where / f"registry.{os.getpid()}.part"
    temp.write_text(json.dumps(state, indent=1), encoding="utf-8")
    os.replace(temp, where / "registry.json")


def register(source, *, where: Optional[Path] = None) -> dict:
    """Takes a model: checks its folder, copies it into the registry and lets it serve its kind of work (the newest one serves).
    A model of the same name is replaced."""
    where = where or folder()
    told = read(source)
    home = where / told["name"]
    with _LOCK:
        if Path(source).resolve() != home.resolve():
            fresh = where / f".{told['name']}.{os.getpid()}.part"
            shutil.rmtree(fresh, ignore_errors=True)
            fresh.mkdir(parents=True)
            for file in [*told["files"], "model.json"]:
                (fresh / file).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(Path(source) / file, fresh / file)
            shutil.rmtree(home, ignore_errors=True)
            os.replace(fresh, home)
        state = _state(where)
        state["models"][told["name"]] = {**{key: told[key] for key in ("version", "capability", "languages", "trained_on", "says")}, "at": int(time.time())}
        state.setdefault("active", {})[_slot(told["capability"], told["languages"])] = told["name"]
        _save(where, state)
    return {**told, "serves": True}


def _slot(capability: str, languages) -> str:
    return capability if capability not in ("speech", "translate") else f"{capability}:{','.join(sorted(languages))}"


def remove(name: str, *, where: Optional[Path] = None) -> bool:
    where = where or folder()
    with _LOCK:
        state = _state(where)
        if name not in state["models"] or not _NAME.match(str(name)):
            return False
        del state["models"][name]
        state["active"] = {slot: model for slot, model in state.get("active", {}).items() if model != name}
        _save(where, state)
        shutil.rmtree(where / name, ignore_errors=True)
    return True


def serving(capability: str, *, language: str = "", where: Optional[Path] = None) -> Optional[dict]:
    """The registered model that serves this kind of work (for speech and translation: in this language), checked again as it lies
    there now. None when there is none, or when its files are no longer what was registered."""
    where = where or folder()
    state = _state(where)
    wanted = str(language or "").lower()
    for slot, name in sorted(state.get("active", {}).items(), key=lambda pair: -(state["models"].get(pair[1], {}).get("at") or 0)):
        model = state["models"].get(name)
        if not model or model["capability"] != capability:
            continue
        if capability in ("speech", "translate") and wanted and not any(code == wanted or code.split("-")[0] == wanted.split("-")[0] for code in model["languages"]):
            continue
        try:
            return {**read(where / name), "folder": str(where / name)}
        except Refused as exc:
            logger.warning("[Studio] the model %s is not used: %s", name, exc)
    return None


def run(model: dict, request: dict, *, timeout: float = 600) -> dict:
    """Asks a registered model: the request goes to its standard input as JSON, its last line of output is the answer. The model
    runs in its own folder with what a program needs of the environment and none of this server's secrets."""
    home = Path(model["folder"])
    env = {key: os.environ[key] for key in ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR") if key in os.environ}
    try:
        done = subprocess.run([shutil.which(model["runs"][0]) or model["runs"][0], *model["runs"][1:]], input=json.dumps(request).encode(),
                              capture_output=True, cwd=str(home), env=env, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Refused(f"the model {model['name']} did not answer: {type(exc).__name__}") from None
    if done.returncode != 0:
        raise Refused(f"the model {model['name']} failed: {done.stderr.decode('utf-8', 'replace').strip().splitlines()[-1][:200] if done.stderr.strip() else done.returncode}")
    try:
        answer = json.loads(done.stdout.decode("utf-8", "replace").strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Refused(f"the model {model['name']} gave no answer that can be read") from None
    if not isinstance(answer, dict):
        raise Refused(f"the model {model['name']} gave no answer that can be read")
    return answer


def speak(lines: list, language: str, out: str, *, where: Optional[Path] = None, timeout: float = 600) -> Optional[dict]:
    """The lines spoken in this language by a registered voice, as a recording in ``out`` (a pause between the lines), or None when
    no registered model speaks it. ``{"model", "version", "language"}``."""
    model = serving("speech", language=language, where=where)
    if model is None:
        return None
    answer = run(model, {"lines": [str(line)[:400] for line in lines][:400], "language": str(language).lower(), "out": str(out)}, timeout=timeout)
    if not os.path.isfile(out) or os.path.getsize(out) < 2000:
        raise Refused(f"the model {model['name']} made no recording")
    return {"model": model["name"], "version": model["version"], "language": str(language).lower(), **({"says": str(answer["says"])[:200]} if answer.get("says") else {})}


def listing(where: Optional[Path] = None) -> dict:
    """Everything in one list: what is built in, what you registered and which of it serves, and what is still open."""
    where = where or folder()
    state = _state(where)
    serves = set(state.get("active", {}).values())
    registered = [{"name": name, **{key: model.get(key) for key in ("version", "capability", "languages", "trained_on", "says", "at")}, "serves": name in serves}
                  for name, model in sorted(state["models"].items())]
    built = dict(BUILT_IN)
    taken = {(model["capability"], code) for model in registered if model["serves"] for code in (model.get("languages") or [""])}
    return {"built_in": [{"capability": capability, "does": does, "made_by": "first-party"} for capability, does in built.items()],
            "registered": registered,
            "open": [{"capability": capability, "needs": needs, **({"served_for": sorted(code for cap, code in taken if cap == capability and code)}
                                                                    if any(cap == capability for cap, _ in taken) else {})}
                     for capability, needs in OPEN.items()],
            "takes": {"capabilities": list(CAPABILITIES), "rights": list(RIGHTS), "runs": list(RUNNERS)}}
