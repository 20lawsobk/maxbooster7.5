"""What stands around a finished film when more than one person works on it: versions with branches, comments at a frame, a link for review.

A project is a film's timeline kept through its changes. Every change is a version that knows the one it came from; a branch is a name
for the newest version of one line of work. A comment belongs to a version and to one frame of it. A review link shows one version to
somebody without an account, who can watch it and leave comments at the frame they stopped on; it gives no way to change the film.

What is live: who has the project open now, at which version and which second of it (asked again every few seconds), and a feed of
what happens in it (a new version, a comment, a comment settled) that a page waits on and shows as it happens. A project has a page:
the film of every version, the comments at their frames, who is here. Nobody edits on that page: a film is changed by a request, and
the new film is kept as the next version. The same request always makes the same film, so a version is its timeline.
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
MOST_VERSIONS, MOST_COMMENTS, MOST_EVENTS = 400, 4000, 3000
PRESENT_FOR = 20  # seconds somebody counts as here after they were last heard from


class ProjectError(ValueError):
    """What was asked cannot be done; ``status`` is the HTTP status that says why."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _name(text: Any, most: int = 80) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()[:most]


def _js(data: Any) -> str:
    """Data written into the script of a page: as JSON in which no character can end the script or start a tag."""
    return json.dumps(data).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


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


def _events(project: dict) -> list:
    """The feed of a project: every change with a running number. A project from before there was a feed gets one from what it holds."""
    if "events" not in project:
        made = [{"kind": "version", "by": v.get("by"), "when": v.get("at"), "version": v["id"], "branch": v.get("branch"), "note": v.get("note")}
                for v in project.get("versions") or []]
        made += [{"kind": "comment", "by": c.get("by"), "when": c.get("when"), "comment": c["id"], "version": c["version"], "at": c["at"],
                  "frame": c["frame"], "text": c["text"], "guest": bool(c.get("guest"))} for c in project.get("comments") or []]
        made.sort(key=lambda event: event.get("when") or 0)
        project["events"] = [{"n": i + 1, **event} for i, event in enumerate(made)]
    return project["events"]


def _event(project: dict, kind: str, by: Any, **what) -> dict:
    events = _events(project)
    event = {"n": (events[-1]["n"] + 1) if events else 1, "kind": kind, "by": _name(by, 60), "when": int(time.time()), **what}
    events.append(event)
    del events[:-MOST_EVENTS]
    return event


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
        _events(project)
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
        _event(project, "version", by, version=vid, branch=branch, note=version["note"], film=version["film"], seconds=version.get("seconds"),
               changed=len(version.get("changed") or []))
        return version

    def create(self, owner: str, timeline: dict, *, name: str = "", note: str = "", film: str = "", members: Optional[list] = None) -> dict:
        """A new project whose first version is this timeline."""
        if not owner:
            raise ProjectError("A project needs its owner.", 401)
        with _LOCK:
            project = {"id": secrets.token_hex(8), "name": _name(name) or "Film", "owner": owner, "members": [m for m in (members or []) if isinstance(m, str)][:40],
                       "created": int(time.time()), "branches": {}, "versions": [], "comments": [], "shares": {}, "events": [], "pages": {}}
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
            _event(project, "branch", owner, branch=name, version=at)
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
        _events(project)
        fps = int(self._timeline(project["id"], version).get("fps") or 24)
        seconds = max(0.0, min(float(found.get("seconds") or 0), float(at or 0)))
        frame = int(round(seconds * fps))
        comment = {"id": f"c{len(project['comments']) + 1}", "version": version, "frame": frame, "at": round(frame / fps, 3), "text": text,
                   "by": _name(by, 60) or "guest", "guest": bool(guest), "when": int(time.time()), "done": False}
        project["comments"].append(comment)
        _event(project, "comment", comment["by"], comment=comment["id"], version=version, at=comment["at"], frame=frame, text=text, guest=bool(guest))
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
                    _event(project, "settled" if done else "opened", owner, comment=comment_id, version=comment["version"])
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
            _event(project, "shared", owner, version=version)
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

    def review_page(self, token: str, film_url: str, post_url: str, here_url: str = "") -> str:
        """One page for whoever has the link: the film, stepping by frames, the comments at their frames, a box to add one. With
        ``here_url`` the page says every few seconds that somebody is watching and where; it is told nothing back."""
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
try{{const r=await fetch({_js(post_url)},{{method:'POST',headers:{{'content-type':'application/json'}},body:JSON.stringify({{at:Math.round(film.currentTime*fps)/fps,text:f.get('text'),by:f.get('by')}})}});
if(!r.ok)throw new Error((await r.json()).detail||'not saved');location.reload()}}catch(x){{told.textContent='The comment was not saved: '+x.message}}}});
const HERE={_js(here_url)};if(HERE){{let me='';try{{me=sessionStorage.getItem('me')||'';if(!me){{me=Math.random().toString(36).slice(2,12)+Date.now().toString(36);sessionStorage.setItem('me',me)}}}}catch(x){{me=Math.random().toString(36).slice(2,12)+Date.now().toString(36)}}
const beat=()=>fetch(HERE,{{method:'POST',headers:{{'content-type':'application/json'}},body:JSON.stringify({{guest:me,at:film.currentTime,by:document.querySelector('[name=by]').value}})}}).catch(()=>{{}});beat();setInterval(beat,4000)}}
</script></body></html>"""

    # ---- what is live: the feed, who is here, and the page that shows both ----

    @staticmethod
    def _feed(project: dict, after: Any = 0, most: Any = 200) -> dict:
        events = _events(project)
        new = [event for event in events if event["n"] > int(after or 0)][: max(1, min(1000, int(most or 200)))]
        return {"events": new, "last": events[-1]["n"] if events else 0}

    def feed(self, pid: str, owner: str, after: int = 0, most: int = 200) -> dict:
        """What happened in a project after event number ``after``, oldest first: versions, comments, comments settled or opened
        again, branches, review links. ``last`` is the number to ask after next time."""
        return self._feed(self._load(pid, owner), after, most)

    def wait(self, pid: str, owner: str, after: int = 0, seconds: float = 25.0, step: float = 0.25) -> dict:
        """The feed, waited for: answers as soon as something happened after ``after``, or with nothing new once ``seconds`` are over."""
        until = time.time() + max(0.0, min(60.0, float(seconds or 0)))
        while True:
            found = self.feed(pid, owner, after)
            if found["events"] or time.time() >= until:
                return found
            time.sleep(step)

    def _present(self, pid: str, now: float) -> dict:
        path = self.folder / pid / "here.json"
        try:
            seen = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
        except (OSError, ValueError):
            seen = {}
        return {who: one for who, one in seen.items() if now - float(one.get("seen") or 0) <= PRESENT_FOR}

    @staticmethod
    def _listed(seen: dict, me: Optional[str] = None) -> list:
        return [{"who": who, "name": one["name"], "version": one["version"], "at": one["at"], "since": int(one["since"]), "guest": one["guest"],
                 "you": who == me} for who, one in sorted(seen.items(), key=lambda pair: (pair[1]["since"], pair[0]))]

    def _here(self, project: dict, who: str, name: str, version: Optional[str], at: Any, guest: bool, now: Optional[float] = None) -> list:
        now = float(time.time() if now is None else now)
        try:
            second = None if at is None else round(max(0.0, float(at)), 3)
        except (TypeError, ValueError):
            second = None
        with _LOCK:
            seen = self._present(project["id"], now)
            seen[who] = {"name": _name(name, 60) or ("guest" if guest else who), "at": second, "seen": now, "guest": bool(guest),
                         "version": version if any(v["id"] == version for v in project["versions"]) else None,
                         "since": (seen.get(who) or {}).get("since", now)}
            _write(self.folder / project["id"] / "here.json", seen)
        return self._listed(seen, who)

    def here(self, pid: str, owner: str, *, name: str = "", version: Optional[str] = None, at: Any = None, now: Optional[float] = None) -> list:
        """Says that somebody has the project open now, at which version and which second of it, and answers who has: everybody heard
        from in the last twenty seconds, the one longest here first. To stay on the list it is said again every few seconds."""
        return self._here(self._load(pid, owner), owner, name or owner, version, at, False, now)

    def present(self, pid: str, owner: str, now: Optional[float] = None) -> list:
        """Who has the project open now, without saying that one is here oneself."""
        self._load(pid, owner)
        return self._listed(self._present(pid, float(time.time() if now is None else now)), owner)

    def left(self, pid: str, owner: str) -> None:
        """Somebody closed the project: off the list at once, not after twenty seconds."""
        self._gone(self._load(pid, owner)["id"], owner)

    def _gone(self, pid: str, who: str) -> None:
        with _LOCK:
            seen = self._present(pid, time.time())
            if seen.pop(who, None) is not None:
                _write(self.folder / pid / "here.json", seen)

    def review_here(self, token: str, guest: str, *, name: str = "", at: Any = None, now: Optional[float] = None) -> None:
        """A guest with a review link is watching: the members see that somebody is, and where in the film. The guest is told nothing
        about who else is here."""
        project, vid = self._shared(token)
        if not re.fullmatch(r"[A-Za-z0-9_-]{6,40}", str(guest or "")):
            raise ProjectError("A guest says who they are with the id their page made.")
        self._here(project, "guest:" + guest, name or "guest", vid, at, True, now)

    def page_link(self, pid: str, owner: str) -> dict:
        """A link to the page of a project for one of its people (the owner or a member): whoever has it sees every version, the
        comments, who is here and what happens as it happens, and comments as that person. It gives no way to change a film."""
        with _LOCK:
            project = self._load(pid, owner)
            token = secrets.token_urlsafe(24)
            project.setdefault("pages", {})[token] = {"who": owner, "at": int(time.time())}
            _write(self._path(pid), project)
            index = self.folder / "pages.json"
            known = json.loads(index.read_text(encoding="utf-8")) if index.is_file() else {}
            known[token] = pid
            _write(index, known)
        return {"token": token}

    def page_unlink(self, pid: str, owner: str, token: str) -> bool:
        with _LOCK:
            project = self._load(pid, owner)
            gone = (project.get("pages") or {}).pop(token, None) is not None
            _write(self._path(pid), project)
        return gone

    def _paged(self, token: str) -> tuple:
        index = self.folder / "pages.json"
        known = json.loads(index.read_text(encoding="utf-8")) if index.is_file() else {}
        pid = known.get(str(token))
        if not pid:
            raise ProjectError("That page link is not valid.", 404)
        project = self._load(pid, None)
        page = (project.get("pages") or {}).get(str(token))
        if not page or (page["who"] != project.get("owner") and page["who"] not in (project.get("members") or [])):
            raise ProjectError("That page link was withdrawn.", 404)
        return project, page["who"]

    @staticmethod
    def _by_link(version: dict, films: Optional[str]) -> dict:
        """A version as a link shows it: its film at the address the link itself serves (``films + '/' + its id``), because the
        stored address belongs to the owner alone and whoever holds only the link could not load it."""
        return {**version, "film": f"{films}/{version['id']}"} if films and version.get("film") else version

    def _film_by_link(self, project: dict, version: str) -> tuple:
        """The stored address of a version's film, and whose film it has to be for a link to show it: whoever kept the version,
        while they are on the project, and otherwise its owner. A link never shows a film that is not theirs."""
        found = self._version(project, version)
        people = [who for who in (project.get("owner"), *(project.get("members") or [])) if isinstance(who, str) and who]
        return str(found.get("film") or ""), [who for who in people if _name(who, 80) == found.get("by")] or people[:1]

    def page_film(self, token: str, version: str) -> tuple:
        """The film of one version (its stored address, and whose it has to be), for whoever holds the page link of its project."""
        project, _who = self._paged(token)
        return self._film_by_link(project, version)

    def review_film(self, token: str) -> tuple:
        """The film a review link shows: its stored address, and whose it has to be."""
        project, vid = self._shared(token)
        return self._film_by_link(project, vid)

    def page(self, token: str, films: Optional[str] = None) -> dict:
        """What the page of a project shows: its versions by branch, its comments, who is looking, and where the feed stands.
        With ``films`` every version's film is given at ``films + '/' + its id``, where the link serves it."""
        project, who = self._paged(token)
        newest = project["branches"].get("main") or project["versions"][-1]["id"]
        return {"id": project["id"], "name": project["name"], "you": who, "branches": project["branches"],
                "versions": [self._by_link(version, films) for version in project["versions"]],
                "comments": project["comments"], "fps": int(self._timeline(project["id"], newest).get("fps") or 24), "newest": newest,
                "last": self._feed(project)["last"], "here": self._listed(self._present(project["id"], time.time()), who)}

    def page_feed(self, token: str, after: int = 0, films: Optional[str] = None) -> dict:
        found = self._feed(self._paged(token)[0], after)
        if films:  # a new version's film, where the link serves it
            found["events"] = [{**event, "film": f"{films}/{event['version']}"} if event.get("kind") == "version" and event.get("film")
                               else event for event in found["events"]]
        return found

    def page_here(self, token: str, *, name: str = "", version: Optional[str] = None, at: Any = None, now: Optional[float] = None) -> list:
        project, who = self._paged(token)
        return self._here(project, who, name or who, version, at, False, now)

    def page_left(self, token: str) -> None:
        project, who = self._paged(token)
        self._gone(project["id"], who)

    def page_comment(self, token: str, version: str, at: float, text: str) -> dict:
        with _LOCK:
            project, who = self._paged(token)
            comment = self._comment(project, version or project["branches"]["main"], at, text, who, False)
            _write(self._path(project["id"]), project)
        return comment

    def page_settle(self, token: str, comment_id: str, done: bool = True) -> dict:
        project, who = self._paged(token)
        return self.settle(project["id"], who, comment_id, done)

    def project_page(self, token: str, base: str, films: Optional[str] = None) -> str:
        """The page of a project, for one of its people. ``base`` is where its calls go: ``base + '/data'``, ``'/feed'``, ``'/here'``,
        ``'/left'``, ``'/comments'``. It loads once and then stays as it is: what others do appears on it as it happens.
        ``films`` is where the link serves the film of each version (see ``page``)."""
        shown = self.page(token, films)
        e = html.escape
        return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{e(shown["name"])} — project</title><style>
body{{font:16px/1.45 system-ui,sans-serif;margin:0;background:#111;color:#eee}}main{{max-width:1040px;margin:0 auto;padding:16px;display:grid;gap:20px;grid-template-columns:minmax(0,3fr) minmax(0,2fr)}}
@media (max-width:760px){{main{{grid-template-columns:minmax(0,1fr)}}}}h1{{font-size:1.4rem;margin:0 0 4px}}h2{{font-size:1rem;margin:18px 0 6px;color:#bbb;font-weight:600}}
video{{width:100%;max-height:64vh;background:#000;border-radius:8px}}button{{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #555;background:#222;color:#eee;cursor:pointer}}
button[aria-pressed=true]{{background:#eee;color:#111;border-color:#eee}}ul{{list-style:none;padding:0;margin:0}}li{{padding:8px 0;border-bottom:1px solid #2c2c2c}}li.done{{opacity:.5}}
textarea{{font:inherit;width:100%;box-sizing:border-box;padding:8px;border-radius:6px;border:1px solid #555;background:#1b1b1b;color:#eee}}
.row{{display:flex;gap:8px;align-items:center;margin:10px 0;flex-wrap:wrap}}#where{{font-variant-numeric:tabular-nums}}.dot{{display:inline-block;width:.6em;height:.6em;border-radius:50%;background:#3fe0a0;margin-right:.5em}}
.dot.guest{{background:#ffd23f}}small{{color:#999}}#log li{{font-size:.9rem;color:#bbb}}:focus-visible{{outline:2px solid #6cf;outline-offset:2px}}</style></head><body><main>
<section><h1>{e(shown["name"])}</h1><p><small>You are <b id="you">{e(shown["you"])}</b>. Nothing is changed on this page: a film is changed by a request, and the new film appears here as the next version.</small></p>
<video id="film" controls playsinline></video>
<div class="row"><button type="button" id="back">&minus; 1 frame</button><button type="button" id="on">+ 1 frame</button><span id="where">frame 0</span><span id="which"></span></div>
<form id="say"><label for="text">Comment at this frame</label><textarea id="text" name="text" rows="3" maxlength="2000" required></textarea>
<div class="row"><button>Leave comment</button><span id="told" role="status"></span></div></form>
<h2>Comments on this version</h2><ul id="comments"></ul></section>
<aside><h2>Here now</h2><ul id="here" aria-live="polite"></ul><h2>Versions</h2><ul id="versions"></ul><h2>What happened</h2><ul id="log" aria-live="polite"></ul></aside></main><script>
const BASE={_js(base)},S={_js({k: shown[k] for k in ("you", "branches", "versions", "comments", "fps", "newest", "last", "here")})};
const $=(id)=>document.getElementById(id),film=$('film'),fps=S.fps,clock=(s)=>Math.floor(s/60)+':'+(s%60).toFixed(2).padStart(5,'0'),el=(tag,text)=>{{const x=document.createElement(tag);if(text!==undefined)x.textContent=text;return x}};
let version=S.newest,last=S.last;
const call=async(path,body)=>{{const r=await fetch(BASE+path,body===undefined?{{}}:{{method:'POST',headers:{{'content-type':'application/json'}},body:JSON.stringify(body)}});if(!r.ok)throw new Error(((await r.json().catch(()=>({{}}))).detail)||('answer '+r.status));return r.json()}};
const showWhere=()=>{{$('where').textContent='frame '+Math.round(film.currentTime*fps)+' ('+film.currentTime.toFixed(2)+' s)'}};
film.addEventListener('timeupdate',showWhere);film.addEventListener('seeked',showWhere);
$('back').onclick=()=>{{film.pause();film.currentTime=Math.max(0,(Math.round(film.currentTime*fps)-1)/fps)}};$('on').onclick=()=>{{film.pause();film.currentTime=(Math.round(film.currentTime*fps)+1)/fps}};
function drawVersions(){{const ul=$('versions');ul.replaceChildren();const tip=Object.fromEntries(Object.entries(S.branches).map(([b,v])=>[v,b]));
for(const v of [...S.versions].reverse()){{const li=el('li'),b=el('button',v.id+(tip[v.id]?' · '+tip[v.id]:''));b.type='button';b.setAttribute('aria-pressed',String(v.id===version));b.onclick=()=>pick(v.id);
li.append(b,' ',el('small',(v.note||'')+' — '+(v.by||'')+(v.parent?', from '+v.parent:'')));ul.append(li)}}}}
function drawComments(){{const ul=$('comments');ul.replaceChildren();for(const c of S.comments.filter((c)=>c.version===version).sort((a,b)=>a.frame-b.frame)){{const li=el('li');if(c.done)li.className='done';li.dataset.id=c.id;
const go=el('button',clock(c.at));go.type='button';go.onclick=()=>{{film.currentTime=c.at;film.pause()}};const box=el('input');box.type='checkbox';box.checked=!!c.done;box.setAttribute('aria-label','settled');
box.onchange=()=>call('/comments',{{comment:c.id,done:box.checked}}).catch((x)=>{{$('told').textContent='Not saved: '+x.message}});
li.append(go,' ',el('b',c.by+(c.guest?' (guest)':'')),' frame '+c.frame+' ',box,el('br'),c.text);ul.append(li)}}}}
function drawHere(list){{const ul=$('here');ul.replaceChildren();for(const p of list){{const li=el('li'),d=el('span');d.className='dot'+(p.guest?' guest':'');li.append(d,el('b',p.name+(p.you?' (you)':p.guest?' (guest)':'')),' ',el('small',(p.version||'')+(p.at===null||p.at===undefined?'':' at '+clock(p.at))));ul.append(li)}}}}
function pick(id){{version=id;const v=S.versions.find((x)=>x.id===id);if(v&&v.film&&film.getAttribute('src')!==v.film)film.src=v.film;$('which').textContent=' · '+id;drawVersions();drawComments()}}
function said(text){{const li=el('li',text);$('log').prepend(li);while($('log').children.length>30)$('log').lastChild.remove()}}
function took(ev){{if(ev.kind==='version'){{if(!S.versions.some((v)=>v.id===ev.version))S.versions.push({{id:ev.version,branch:ev.branch,note:ev.note,by:ev.by,film:ev.film,seconds:ev.seconds}});S.branches[ev.branch]=ev.version;drawVersions();said(ev.by+' added '+ev.version+(ev.note?': '+ev.note:''))}}
else if(ev.kind==='comment'){{if(!S.comments.some((c)=>c.id===ev.comment))S.comments.push({{id:ev.comment,version:ev.version,frame:ev.frame,at:ev.at,text:ev.text,by:ev.by,guest:ev.guest,done:false}});drawComments();said(ev.by+' commented on '+ev.version+' at '+clock(ev.at))}}
else if(ev.kind==='settled'||ev.kind==='opened'){{const c=S.comments.find((c)=>c.id===ev.comment);if(c)c.done=ev.kind==='settled';drawComments();said(ev.by+(ev.kind==='settled'?' settled ':' opened ')+ev.comment)}}
else if(ev.kind==='branch'){{S.branches[ev.branch]=ev.version;drawVersions();said(ev.by+' started the branch '+ev.branch)}}else if(ev.kind==='shared')said(ev.by+' made a review link for '+ev.version)}}
async function listen(){{for(;;){{try{{const f=await call('/feed?after='+last+'&wait=25');for(const ev of f.events)took(ev);last=Math.max(last,f.last)}}catch(x){{await new Promise((r)=>setTimeout(r,3000))}}}}}}
async function beat(){{try{{drawHere(await call('/here',{{version,at:film.currentTime}}))}}catch(x){{}}}}
$('say').addEventListener('submit',async(ev)=>{{ev.preventDefault();$('told').textContent='Sending…';try{{await call('/comments',{{version,at:Math.round(film.currentTime*fps)/fps,text:$('text').value}});$('text').value='';$('told').textContent='Saved.'}}catch(x){{$('told').textContent='The comment was not saved: '+x.message}}}});
addEventListener('pagehide',()=>{{navigator.sendBeacon&&navigator.sendBeacon(BASE+'/left')}});
pick(version);drawHere(S.here);beat();setInterval(beat,4000);listen();
</script></body></html>"""
