"""What stands around a finished film when more than one person works on it: versions with branches, comments at a frame, a link for review.

A project is a film's timeline kept through its changes. Every change is a version that knows the one it came from; a branch is a name
for the newest version of one line of work. A comment belongs to a version and to one frame of it. A review link shows one version to
somebody without an account, who can watch it and leave comments at the frame they stopped on; it gives no way to change the film.

Nothing here is live: two people do not see each other's cursors. The same request always makes the same film, so a version is its timeline.
"""
from __future__ import annotations

import html
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Optional

_LOCK = threading.Lock()
MOST_VERSIONS, MOST_COMMENTS = 400, 4000


class ProjectError(ValueError):
    """What was asked cannot be done; ``status`` is the HTTP status that says why."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _name(text: Any, most: int = 80) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()[:most]


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.part")
    temp.write_text(json.dumps(data), encoding="utf-8")
    os.replace(temp, path)


def summary(timeline: dict) -> dict:
    """A timeline in a few lines, for a list of versions."""
    video = timeline.get("video") or []
    lines = timeline.get("voice") or timeline.get("signs") or []
    return {"seconds": timeline.get("seconds"), "shots": len(video), "lines": len(lines), "titles": len(timeline.get("titles") or []),
            "effects": len(timeline.get("effects") or []), "size": f"{timeline.get('width')}x{timeline.get('height')}"}


def changes(before: dict, after: dict) -> list:
    """What differs between two timelines, in plain words, piece by piece."""
    out: list = []
    if before.get("seconds") != after.get("seconds"):
        out.append(f"length: {before.get('seconds')} s -> {after.get('seconds')} s")
    old = {v.get("id"): v for v in before.get("video") or []}
    new = {v.get("id"): v for v in after.get("video") or []}
    for key in new.keys() - old.keys():
        out.append(f"shot {key} is new ({new[key].get('what')}, {new[key].get('start')}-{new[key].get('end')} s)")
    for key in old.keys() - new.keys():
        out.append(f"shot {key} is gone")
    for key in old.keys() & new.keys():
        a, b = old[key], new[key]
        said = []
        if a.get("source") != b.get("source") or a.get("what") != b.get("what"):
            said.append(f"shows {b.get('what')} instead of {a.get('what')}")
        if (a.get("start"), a.get("end")) != (b.get("start"), b.get("end")):
            said.append(f"runs {b.get('start')}-{b.get('end')} s instead of {a.get('start')}-{a.get('end')} s")
        for field, word in (("move", "the camera moves"), ("turn", "comes in by")):
            if a.get(field) != b.get(field):
                said.append(f"{word} {b.get(field)}")
        if a.get("keys") != b.get("keys"):
            said.append("other keyframes")
        if said:
            out.append(f"shot {key}: " + ", ".join(said))
    texts = lambda t: [line.get("text") for line in (t.get("voice") or t.get("signs") or [])]
    if texts(before) != texts(after):
        was, now = texts(before), texts(after)
        for i in range(max(len(was), len(now))):
            x, y = was[i] if i < len(was) else None, now[i] if i < len(now) else None
            if x != y:
                out.append(f"line {i + 1}: " + ("new: " + str(y) if x is None else "gone" if y is None else f'"{x}" -> "{y}"'))
    for field, word in (("titles", "titles"), ("layers", "layers"), ("effects", "sound effects")):
        a, b = before.get(field) or [], after.get(field) or []
        if a != b:
            out.append(f"{word}: {len(a)} -> {len(b)}" if len(a) != len(b) else f"{word} changed")
    if (before.get("card") or {}) != (after.get("card") or {}):
        out.append("the card changed")
    if (before.get("mix") or {}) != (after.get("mix") or {}):
        out.append("the mix changed")
    ask_a, ask_b = before.get("ask") or {}, after.get("ask") or {}
    for field, word in (("look", "look"), ("colour", "colour"), ("voice", "voice"), ("style", "music style"), ("presenter", "presenter")):
        if ask_a.get(field) != ask_b.get(field):
            out.append(f"{word}: {ask_a.get(field)} -> {ask_b.get(field)}")
    return out


class Projects:
    """Projects in a folder: one file a project, the timelines of its versions beside it."""

    def __init__(self, folder):
        self.folder = Path(folder)

    def _path(self, pid: str) -> Path:
        if not re.fullmatch(r"[a-f0-9]{16}", str(pid)):
            raise ProjectError("There is no such project.", 404)
        return self.folder / f"{pid}.json"

    def _load(self, pid: str, owner: Optional[str]) -> dict:
        path = self._path(pid)
        if not path.is_file():
            raise ProjectError("There is no such project.", 404)
        project = json.loads(path.read_text(encoding="utf-8"))
        if owner is not None and project.get("owner") != owner and owner not in (project.get("members") or []):
            raise ProjectError("That project belongs to somebody else.", 403)
        return project

    def _timeline(self, pid: str, vid: str) -> dict:
        return json.loads((self.folder / pid / f"{vid}.json").read_text(encoding="utf-8"))

    def _version(self, project: dict, vid: Optional[str]) -> dict:
        for version in project["versions"]:
            if version["id"] == vid:
                return version
        raise ProjectError("There is no such version.", 404)

    def _add(self, project: dict, timeline: dict, *, parent, branch, note, by, film) -> dict:
        if not isinstance(timeline, dict) or not isinstance(timeline.get("video"), list):
            raise ProjectError("A version is the timeline of a finished film.")
        if len(project["versions"]) >= MOST_VERSIONS:
            raise ProjectError(f"A project holds {MOST_VERSIONS} versions.", 409)
        vid = f"v{len(project['versions']) + 1}"
        version = {"id": vid, "parent": parent, "branch": branch, "note": _name(note, 300), "by": _name(by, 80), "at": int(time.time()),
                   "film": _name(film, 300) or None, **summary(timeline)}
        if parent:
            try:
                version["changed"] = changes(self._timeline(project["id"], parent), timeline)[:60]
            except (OSError, ValueError):
                version["changed"] = []
        _write(self.folder / project["id"] / f"{vid}.json", timeline)
        project["versions"].append(version)
        project["branches"][branch] = vid
        return version

    def create(self, owner: str, timeline: dict, *, name: str = "", note: str = "", film: str = "", members: Optional[list] = None) -> dict:
        """A new project whose first version is this timeline."""
        if not owner:
            raise ProjectError("A project needs its owner.", 401)
        with _LOCK:
            project = {"id": secrets.token_hex(8), "name": _name(name) or "Film", "owner": owner, "members": [m for m in (members or []) if isinstance(m, str)][:40],
                       "created": int(time.time()), "branches": {}, "versions": [], "comments": [], "shares": {}}
            self._add(project, timeline, parent=None, branch="main", note=note or "first version", by=owner, film=film)
            _write(self._path(project["id"]), project)
        return self.view(project)

    def view(self, project: dict) -> dict:
        return {key: project[key] for key in ("id", "name", "owner", "members", "created", "branches", "versions")} | {
            "comments": project["comments"], "shares": [{"version": share["version"], "at": share["at"]} for share in project["shares"].values()]}

    def get(self, pid: str, owner: str) -> dict:
        return self.view(self._load(pid, owner))

    def timeline(self, pid: str, owner: str, version: Optional[str] = None, branch: str = "main") -> dict:
        project = self._load(pid, owner)
        vid = version or project["branches"].get(branch)
        self._version(project, vid)
        return self._timeline(pid, vid)

    def commit(self, pid: str, owner: str, timeline: dict, *, branch: str = "main", parent: Optional[str] = None, note: str = "", film: str = "") -> dict:
        """A new version on a branch. Its parent is the newest version of that branch, unless one is named; a new name starts a branch there."""
        with _LOCK:
            project = self._load(pid, owner)
            branch = re.sub(r"[^\w-]", "", str(branch or "main"))[:40] or "main"
            parent = parent or project["branches"].get(branch) or project["branches"].get("main")
            self._version(project, parent)
            version = self._add(project, timeline, parent=parent, branch=branch, note=note, by=owner, film=film)
            _write(self._path(pid), project)
        return version

    def branch(self, pid: str, owner: str, name: str, at: Optional[str] = None) -> dict:
        """A new name for a line of work that starts at a version (the newest of main, unless one is named)."""
        with _LOCK:
            project = self._load(pid, owner)
            name = re.sub(r"[^\w-]", "", str(name or ""))[:40]
            if not name or name in project["branches"]:
                raise ProjectError("A branch needs a name that is not taken (letters, digits, - and _).")
            at = at or project["branches"]["main"]
            self._version(project, at)
            project["branches"][name] = at
            _write(self._path(pid), project)
        return {"branch": name, "at": at}

    def history(self, pid: str, owner: str, branch: str = "main") -> list:
        """The versions of a branch, newest first, back to the first version of the project."""
        project = self._load(pid, owner)
        by_id = {version["id"]: version for version in project["versions"]}
        out, vid = [], project["branches"].get(branch)
        if vid is None:
            raise ProjectError("There is no such branch.", 404)
        while vid and vid in by_id and len(out) < MOST_VERSIONS:
            out.append(by_id[vid])
            vid = by_id[vid]["parent"]
        return out

    def compare(self, pid: str, owner: str, a: str, b: str) -> list:
        project = self._load(pid, owner)
        self._version(project, a), self._version(project, b)
        return changes(self._timeline(pid, a), self._timeline(pid, b))

    def _comment(self, project: dict, version: str, at: float, text: str, by: str, guest: bool) -> dict:
        found = self._version(project, version)
        text = str(text or "").strip()[:2000]
        if not text:
            raise ProjectError("A comment needs its words.")
        if len(project["comments"]) >= MOST_COMMENTS:
            raise ProjectError(f"A project holds {MOST_COMMENTS} comments.", 409)
        fps = int(self._timeline(project["id"], version).get("fps") or 24)
        seconds = max(0.0, min(float(found.get("seconds") or 0), float(at or 0)))
        frame = int(round(seconds * fps))
        comment = {"id": f"c{len(project['comments']) + 1}", "version": version, "frame": frame, "at": round(frame / fps, 3), "text": text,
                   "by": _name(by, 60) or "guest", "guest": bool(guest), "when": int(time.time()), "done": False}
        project["comments"].append(comment)
        return comment

    def comment(self, pid: str, owner: str, version: str, at: float, text: str) -> dict:
        """A comment at a second of a version; it is kept at the frame that second falls on."""
        with _LOCK:
            project = self._load(pid, owner)
            comment = self._comment(project, version, at, text, owner, False)
            _write(self._path(pid), project)
        return comment

    def settle(self, pid: str, owner: str, comment_id: str, done: bool = True) -> dict:
        with _LOCK:
            project = self._load(pid, owner)
            for comment in project["comments"]:
                if comment["id"] == comment_id:
                    comment["done"] = bool(done)
                    _write(self._path(pid), project)
                    return comment
        raise ProjectError("There is no such comment.", 404)

    def share(self, pid: str, owner: str, version: Optional[str] = None) -> dict:
        """A link for review of one version: whoever has it can watch and comment, and nothing else."""
        with _LOCK:
            project = self._load(pid, owner)
            if project.get("owner") != owner:
                raise ProjectError("Only the owner of a project shares it.", 403)
            version = version or project["branches"]["main"]
            self._version(project, version)
            token = secrets.token_urlsafe(24)
            project["shares"][token] = {"version": version, "at": int(time.time())}
            _write(self._path(pid), project)
            index = self.folder / "shares.json"
            known = json.loads(index.read_text(encoding="utf-8")) if index.is_file() else {}
            known[token] = pid
            _write(index, known)
        return {"token": token, "version": version}

    def unshare(self, pid: str, owner: str, token: str) -> bool:
        with _LOCK:
            project = self._load(pid, owner)
            gone = project["shares"].pop(token, None) is not None
            _write(self._path(pid), project)
        return gone

    def _shared(self, token: str) -> tuple:
        index = self.folder / "shares.json"
        known = json.loads(index.read_text(encoding="utf-8")) if index.is_file() else {}
        pid = known.get(str(token))
        if not pid:
            raise ProjectError("That review link is not valid.", 404)
        project = self._load(pid, None)
        share = project["shares"].get(str(token))
        if not share:
            raise ProjectError("That review link was withdrawn.", 404)
        return project, share["version"]

    def review(self, token: str) -> dict:
        """What a review link shows: the version, its film, and the comments on it."""
        project, vid = self._shared(token)
        version = self._version(project, vid)
        timeline = self._timeline(project["id"], vid)
        return {"name": project["name"], "version": version, "fps": int(timeline.get("fps") or 24),
                "comments": [c for c in project["comments"] if c["version"] == vid]}

    def review_comment(self, token: str, at: float, text: str, by: str = "") -> dict:
        with _LOCK:
            project, vid = self._shared(token)
            comment = self._comment(project, vid, at, text, by, True)
            _write(self._path(project["id"]), project)
        return comment

    def review_page(self, token: str, film_url: str, post_url: str) -> str:
        """One page for whoever has the link: the film, stepping by frames, the comments at their frames, a box to add one."""
        shown = self.review(token)
        e, fps = html.escape, shown["fps"]
        rows = "".join(
            f'<li data-at="{c["at"]}"{" class=done" if c["done"] else ""}><button type="button">{int(c["at"] // 60)}:{c["at"] % 60:05.2f}</button> '
            f'<b>{e(c["by"])}</b> frame {c["frame"]}<br>{e(c["text"])}</li>' for c in sorted(shown["comments"], key=lambda c: c["frame"]))
        return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{e(shown["name"])} — review</title><style>
body{{font:16px/1.45 system-ui,sans-serif;margin:0;background:#111;color:#eee}}main{{max-width:760px;margin:0 auto;padding:16px}}
video{{width:100%;max-height:70vh;background:#000;border-radius:8px}}button{{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #555;background:#222;color:#eee}}
ul{{list-style:none;padding:0}}li{{padding:10px 0;border-bottom:1px solid #333}}li.done{{opacity:.5}}textarea,input{{font:inherit;width:100%;box-sizing:border-box;padding:8px;border-radius:6px;border:1px solid #555;background:#1b1b1b;color:#eee}}
.row{{display:flex;gap:8px;align-items:center;margin:10px 0;flex-wrap:wrap}}#where{{font-variant-numeric:tabular-nums}}</style></head><body><main>
<h1>{e(shown["name"])}</h1><p>Version {e(shown["version"]["id"])}{" — " + e(shown["version"]["note"]) if shown["version"].get("note") else ""}</p>
<video id="film" src="{e(film_url)}" controls playsinline></video>
<div class="row"><button type="button" id="back">&minus; 1 frame</button><button type="button" id="on">+ 1 frame</button><span id="where">frame 0</span></div>
<form id="say"><label>Your name <input name="by" maxlength="60"></label><label>Comment at this frame <textarea name="text" rows="3" maxlength="2000" required></textarea></label>
<div class="row"><button>Leave comment</button><span id="told" role="status"></span></div></form>
<h2>Comments</h2><ul id="list">{rows}</ul></main><script>
const film=document.getElementById('film'),fps={fps},where=document.getElementById('where'),told=document.getElementById('told');
const show=()=>{{where.textContent='frame '+Math.round(film.currentTime*fps)+' ('+film.currentTime.toFixed(2)+' s)'}};
film.addEventListener('timeupdate',show);film.addEventListener('seeked',show);
document.getElementById('back').onclick=()=>{{film.pause();film.currentTime=Math.max(0,(Math.round(film.currentTime*fps)-1)/fps)}};
document.getElementById('on').onclick=()=>{{film.pause();film.currentTime=(Math.round(film.currentTime*fps)+1)/fps}};
document.getElementById('list').addEventListener('click',(ev)=>{{const li=ev.target.closest('li');if(li){{film.currentTime=+li.dataset.at;film.pause()}}}});
document.getElementById('say').addEventListener('submit',async(ev)=>{{ev.preventDefault();const f=new FormData(ev.target);told.textContent='Sending…';
try{{const r=await fetch({json.dumps(post_url)},{{method:'POST',headers:{{'content-type':'application/json'}},body:JSON.stringify({{at:Math.round(film.currentTime*fps)/fps,text:f.get('text'),by:f.get('by')}})}});
if(!r.ok)throw new Error((await r.json()).detail||'not saved');location.reload()}}catch(x){{told.textContent='The comment was not saved: '+x.message}}}});
</script></body></html>"""
