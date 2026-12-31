"""Free pictures, clips and sounds for films, from collections that give them to everybody.

What a film shows is photographed by the model's camera or painted. Where a request asks for b-roll, a picture or a clip of a place or
a thing can stand in that nobody has to pay for or ask about: works under CC0 1.0 or in the public domain, found through two catalogues.

* pictures and sounds  api.openverse.org, the catalogue of openly licensed works, asked for CC0 and public-domain marks only
* clips                commons.wikimedia.org, asked for video files; kept only where the file's own licence is CC0 or public domain

A catalogue's word is not enough. Every row is checked again here: the licence, a page it came from, the kind of file, its size. And
people are left out: a title or a tag that names a person, a face, a crowd or a portrait keeps the work out, as weapons and the like
do. That is a check of words: a face nobody wrote down can slip through it, so a film that must not show one uses its own pictures.

What is wanted now comes from awareness (``lead``): the posts of the current trend report are counted for the places and things they
speak of, and b-roll for the commonest is fetched ahead of time, so that a film about it finds its picture already here. Nothing of a
post is kept: only how many spoke of the sea, of rain, of a city at night.

Nothing waits for this. Without network the stock stays as it is, and a film without stock is made as it always was.
"""
from __future__ import annotations

import hashlib
import html
import json
import logging
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Callable, Iterable, Optional
from urllib.parse import quote, urlencode

from . import supply

logger = logging.getLogger("maxcore.studio")

OPENVERSE = "https://api.openverse.org/v1"
COMMONS = "https://commons.wikimedia.org/w/api.php"
KINDS = ("picture", "clip", "sound")
LIMIT_MB = 600
PER_SUBJECT = 3
AGAIN_SECONDS = 12 * 3600
START_AFTER_SECONDS = 420
_BIGGEST = {"picture": 14 * 1024 * 1024, "clip": 64 * 1024 * 1024, "sound": 24 * 1024 * 1024}
_LOCK = threading.Lock()

# Who is left out: people by any word for them, and what the camera's stock leaves out too (supply._PEOPLE, supply._WEAPONS).
_PERSONS = re.compile(r"\b(?:persons?|people|humans?|m[ae]n|wom[ae]n|girls?|boys?|child(?:ren)?|kids?|bab(?:y|ies)|toddlers?|teens?|"
                      r"ladies|lady|guys?|couples?|famil(?:y|ies)|brides?|grooms?|weddings?|crowds?|audiences?|selfies?|models?|"
                      r"portraits?|headshots?|faces?|smil\w*|actors?|actress(?:es)?|singers?|musicians?|players?|dancers?|athletes?|"
                      r"celebrit\w*|presidents?|politicians?|soldiers?|police|protest\w*|nudes?|naked|bod(?:y|ies)|bikinis?|"
                      r"mother|father|mom|dad|son|daughter|friends?|students?|workers?|tourists?|pedestrians?)\b", re.I)
_HARMLESS = re.compile(r"\b(?:bod(?:y|ies) of water|record players?|cd players?|cassette players?|head of (?:the )?(?:valley|lake|river|bay)|"
                       r"rock faces?|cliff faces?|clock faces?|north face|south face|east face|west face)\b", re.I)
_FILES = {"picture": ("jpg", "jpeg", "png", "webp"), "clip": ("webm", "ogv", "mp4"), "sound": ("mp3", "ogg", "oga", "wav", "flac")}

# What b-roll there is to want: places and things, each with the words a post may use for it.
SUBJECTS = {
    "ocean": ("ocean", "sea", "waves", "surf"), "beach": ("beach", "shore", "coast", "seaside"), "mountains": ("mountain", "mountains", "peaks", "alps"),
    "forest": ("forest", "woods", "trees", "pines"), "desert": ("desert", "dunes"), "lake": ("lake", "lakeside"), "river": ("river", "stream", "waterfall"),
    "city skyline": ("skyline", "downtown", "skyscrapers", "city lights"), "city at night": ("night drive", "late night", "after dark", "city at night", "midnight"),
    "street": ("street", "streets", "alley", "sidewalk"), "road": ("road", "highway", "road trip", "open road"), "rain": ("rain", "rainy", "raindrops", "storm"),
    "snow": ("snow", "snowy", "winter", "frost"), "clouds": ("clouds", "cloudy", "big sky"), "sunset": ("sunset", "golden hour", "dusk", "sunrise"),
    "stars": ("stars", "night sky", "milky way", "galaxy"), "fire": ("fire", "bonfire", "campfire", "flames"), "flowers": ("flowers", "bloom", "petals", "garden"),
    "field": ("field", "meadow", "countryside", "farm"), "neon lights": ("neon", "neon sign", "neon lights"), "coffee": ("coffee", "latte", "espresso", "cafe"),
    "vinyl records": ("vinyl", "record store", "record collection", "turntable"), "recording studio": ("studio session", "recording studio", "mixing desk", "vocal booth"),
    "piano": ("piano", "keys", "keyboard"), "guitar": ("guitar", "guitars", "strumming"), "drums": ("drums", "drum kit", "drummer"),
    "concert lights": ("concert", "stage lights", "festival", "spotlight"), "train": ("train", "subway", "railway"), "rooftop": ("rooftop", "rooftops"),
    "bridge": ("bridge", "bridges"),
}


class Refused(ValueError):
    """A work that is not taken, with why."""


def wanted() -> bool:
    """Whether this server fetches stock at all (``MAXCORE_STUDIO_STOCK``: on unless it says off)."""
    return os.environ.get("MAXCORE_STUDIO_STOCK", "on").strip().lower() not in {"0", "off", "false", "no"}


def folder() -> Path:
    """Where the stock lies: beside the camera's stock, in its own folder."""
    return supply.folder() / "stock"


def _plain(text) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]*>", " ", str(text or "")))).strip()


def _tags(row: dict) -> list:
    out = []
    for tag in row.get("tags") or []:
        name = tag.get("name") if isinstance(tag, dict) else tag
        if isinstance(name, str) and name.strip():
            out.append(name.strip().lower()[:40])
    return out[:40]


def people(*texts) -> bool:
    """Whether these words speak of a person (or of what the stock leaves out with them)."""
    said = _HARMLESS.sub(" ", " ".join(str(text or "") for text in texts))
    return bool(_PERSONS.search(said) or supply._PEOPLE.search(said) or supply._WEAPONS.search(said))


def _kind_of_file(url: str, said: str = "") -> str:
    ending = (said or re.sub(r"[?#].*$", "", str(url)).rsplit(".", 1)[-1]).lower().strip(".")
    return "jpg" if ending == "jpeg" else "ogg" if ending == "oga" else ending


def _get(url: str, *, most: int, seconds: float = 45) -> bytes:
    """One file or one answer of a catalogue, through the server's careful fetcher (public hosts only, a size limit, a deadline)."""
    from ai_model.native_analysis.safe_http import fetch_bytes
    data, answer = fetch_bytes(url, max_bytes=most, deadline_seconds=seconds, max_redirects=6,
                               allowed_content_types=("application", "image", "video", "audio", "text", "binary"))
    if answer.content_type == "text/html" or data[:256].lstrip()[:14].lower().startswith(b"<!doctype html"):
        raise Refused("a web page came instead of the file")
    return data


def _row(kind: str, *, ident: str, url: str, page: str, title: str, creator: str, licence: str, tags: Iterable[str], source: str,
         width=None, height=None, seconds=None, ending: str = "", also: str = "") -> dict:
    """One work as the stock keeps it, or Refused with why."""
    title, creator = _plain(title)[:160], _plain(creator)[:120]
    tags = [str(tag)[:40] for tag in tags][:40]
    if not supply.free(licence) and str(licence).strip().lower() not in {"cc0", "pdm", "pd", "cc-zero", "public domain mark"}:
        raise Refused(f"its licence is {licence or 'not said'}")
    if not str(url).startswith("https://") or not str(page).startswith("https://"):
        raise Refused("no page it came from")
    ending = _kind_of_file(url, ending)
    if ending not in _FILES[kind]:
        raise Refused(f"a .{ending} file is no {kind}")
    if people(title, " ".join(tags), also):
        raise Refused("it names a person")
    return {"kind": kind, "id": re.sub(r"[^a-z0-9]+", "-", f"{source}-{ident}".lower()).strip("-")[:80], "url": str(url), "page": str(page)[:400],
            "title": title or "Untitled", "creator": creator, "licence": "CC0 1.0" if "cc0" in str(licence).lower() or "zero" in str(licence).lower() else "Public domain",
            "tags": tags, "source": str(source)[:40], "ending": ending, "width": int(width) if width else None, "height": int(height) if height else None,
            "seconds": round(float(seconds), 2) if seconds else None}


def _openverse(kind: str, words: str, get: Callable, most: int) -> list:
    asked = {"q": words, "license": "cc0,pdm", "page_size": max(1, min(40, most * 3)), "mature": "false"}
    found = json.loads(get(f"{OPENVERSE}/{'images' if kind == 'picture' else 'audio'}/?{urlencode(asked)}", most=4 * 1024 * 1024))
    rows = []
    for one in found.get("results") or []:
        try:
            if one.get("mature"):
                raise Refused("marked mature")
            if kind == "picture" and int(one.get("width") or 0) < 640:
                raise Refused("too small")
            seconds = (float(one.get("duration") or 0) / 1000) or None
            if kind == "sound" and seconds and seconds > 600:
                raise Refused("too long")
            rows.append(_row(kind, ident=str(one.get("id") or ""), url=one.get("url") or "", page=one.get("foreign_landing_url") or "",
                             title=one.get("title") or "", creator=one.get("creator") or "", licence=one.get("license") or "", tags=_tags(one),
                             source=one.get("source") or one.get("provider") or "openverse", width=one.get("width"), height=one.get("height"),
                             seconds=seconds, ending=str(one.get("filetype") or "")))
        except (Refused, TypeError, ValueError):
            continue
    return rows


def _commons(words: str, get: Callable, most: int) -> list:
    asked = {"action": "query", "format": "json", "generator": "search", "gsrnamespace": 6, "gsrlimit": max(1, min(40, most * 4)),
             "gsrsearch": f"{words} filetype:video", "prop": "imageinfo", "iiprop": "url|size|mime|extmetadata",
             "iiextmetadatafilter": "LicenseShortName|License|Artist|ImageDescription|Categories"}
    found = json.loads(get(f"{COMMONS}?{urlencode(asked, quote_via=quote)}", most=4 * 1024 * 1024))
    rows = []
    for one in ((found.get("query") or {}).get("pages") or {}).values():
        try:
            info = (one.get("imageinfo") or [{}])[0]
            meta = {key: _plain((value or {}).get("value")) for key, value in (info.get("extmetadata") or {}).items()}
            if not str(info.get("mime") or "").startswith("video/"):
                raise Refused("no video")
            if int(info.get("size") or 0) > _BIGGEST["clip"]:
                raise Refused("too large")
            title = re.sub(r"^File:|\.\w+$", "", str(one.get("title") or ""))
            tags = [part.strip().lower() for part in re.split(r"[|,]", meta.get("Categories", "")) if part.strip()]
            rows.append(_row("clip", ident=str(one.get("pageid") or title), url=info.get("url") or "", page=info.get("descriptionurl") or "",
                             title=title, creator=meta.get("Artist", ""), licence=meta.get("LicenseShortName") or meta.get("License") or "",
                             tags=tags, source="wikimedia", width=info.get("width"), height=info.get("height"),
                             seconds=info.get("duration"), also=meta.get("ImageDescription", "")))
        except (Refused, TypeError, ValueError):
            continue
    return rows


def search(words: str, kind: str = "picture", *, most: int = 8, get: Optional[Callable] = None) -> list:
    """Works that could be taken for these words, best first: checked rows, nothing fetched yet."""
    if kind not in KINDS:
        raise Refused(f"stock is one of: {', '.join(KINDS)}")
    words = re.sub(r"\s+", " ", re.sub(r"[^\w\s'-]", " ", str(words or ""))).strip()[:80]
    if not words or people(words):
        return []
    rows = _commons(words, get or _get, most) if kind == "clip" else _openverse(kind, words, get or _get, most)
    seen, out = set(), []
    for row in rows:
        if row["id"] not in seen:
            seen.add(row["id"])
            out.append({**row, "words": words.lower()})
    return out[:most]


def _is(raw: bytes, ending: str) -> bool:
    """Whether these bytes begin as a file of this kind does."""
    if ending == "jpg":
        return raw.startswith(b"\xff\xd8\xff")
    if ending == "png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    if ending in ("webp", "wav"):
        return raw.startswith(b"RIFF") and raw[8:12] == (b"WEBP" if ending == "webp" else b"WAVE")
    if ending == "webm":
        return raw.startswith(b"\x1a\x45\xdf\xa3")
    if ending in ("ogv", "ogg"):
        return raw.startswith(b"OggS")
    if ending == "mp4":
        return raw[4:8] == b"ftyp"
    if ending == "mp3":
        return raw.startswith(b"ID3") or (len(raw) > 2 and raw[0] == 0xFF and raw[1] & 0xE0 == 0xE0)
    return ending == "flac" and raw.startswith(b"fLaC")


_FIT = {  # what the stock keeps of a work: a picture no larger than a film needs, a clip without its sound, a sound as it is
    "picture": ("jpg", ["-frames:v", "1", "-vf", "scale='min(2560,iw)':'min(2560,ih)':force_original_aspect_ratio=decrease", "-q:v", "3"]),
    "clip": ("mp4", ["-t", "20", "-an", "-vf", "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)',fps=30",
                     "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]),
}


def _fit(kind: str, raw: bytes, ending: str, out: Path) -> dict:
    """Writes the work in the form a film reads and says how large and how long it is. A file that cannot be read is refused.
    Without ffmpeg the file is kept as it came. What it was written with (a camera's place and time among it) is not kept."""
    ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        out = out.with_suffix(f".{ending}")
        out.write_bytes(raw)
        return {"file": out.name}
    with tempfile.TemporaryDirectory(prefix="maxcore-stock-") as scratch:
        came = Path(scratch) / f"in.{ending}"
        came.write_bytes(raw)
        if kind in _FIT:
            to, how = _FIT[kind]
            made = Path(scratch) / f"out.{to}"
            done = subprocess.run([ffmpeg, "-v", "error", "-y", "-i", str(came), "-map_metadata", "-1", *how, str(made)], capture_output=True, timeout=300)
        else:
            to, made = ending, came
            done = subprocess.run([ffmpeg, "-v", "error", "-t", "5", "-i", str(came), "-f", "null", "-"], capture_output=True, timeout=120)
        if done.returncode != 0 or not made.is_file() or made.stat().st_size < 500:
            raise Refused("the file cannot be read")
        told = subprocess.run([ffprobe, "-v", "error", "-show_entries", "stream=width,height:format=duration", "-of", "json", str(made)],
                              capture_output=True, timeout=60)
        try:
            read = json.loads(told.stdout or b"{}")
            stream = next((one for one in read.get("streams") or [] if one.get("width")), {})
            seconds = float((read.get("format") or {}).get("duration") or 0)
        except (ValueError, TypeError):
            raise Refused("the file cannot be read") from None
        if kind != "sound" and not stream:
            raise Refused("no picture in the file")
        if kind == "sound" and seconds < 0.2:
            raise Refused("no sound in the file")
        out = out.with_suffix(f".{to}")
        shutil.copyfile(made, out)
        return {"file": out.name, "width": stream.get("width"), "height": stream.get("height"),
                "seconds": round(seconds, 2) if kind != "picture" and seconds else None}


def _index(where: Path) -> list:
    path = where / "index.json"
    try:
        return json.loads(path.read_text(encoding="utf-8")).get("items") or [] if path.is_file() else []
    except (OSError, ValueError):
        return []


def _save(where: Path, stock: list) -> None:
    where.mkdir(parents=True, exist_ok=True)
    temp = where / f"index.{os.getpid()}.part"
    temp.write_text(json.dumps({"items": stock}), encoding="utf-8")
    os.replace(temp, where / "index.json")


def items(kind: str = "", where: Optional[Path] = None) -> list:
    """What is in the stock, each with its file's place, its credit and where it came from."""
    where = where or folder()
    return [item for item in _index(where) if (not kind or item["kind"] == kind) and (where / item["kind"] / item["file"]).is_file()]


def credit(item: dict) -> str:
    return f"{item['title']}{' by ' + item['creator'] if item.get('creator') else ''} ({item['licence']}), {item['page']}"


def take(row: dict, *, get: Optional[Callable] = None, where: Optional[Path] = None, limit_mb: Optional[int] = None) -> dict:
    """Fetches one work a search found, checks that the file is what it says, and keeps it with its credit. The same work is not
    fetched twice. When the stock is full, what was fetched longest ago goes."""
    where = where or folder()
    kind = row.get("kind")
    if kind not in KINDS or not {"id", "url", "page", "title", "licence", "ending"} <= set(row):
        raise Refused("not a work a search found")
    with _LOCK:
        stock = _index(where)
        for item in stock:
            if item["id"] == row["id"] and (where / kind / item["file"]).is_file():
                if row.get("words") and row["words"] not in item.get("words", []):  # found again, for other words: it answers to those too
                    item["words"] = [*item.get("words", []), row["words"]][-8:]
                    _save(where, stock)
                return item
    raw = (get or _get)(row["url"], most=_BIGGEST[kind])
    ending = row["ending"]
    if not _is(raw, ending):
        raise Refused(f"the file is not a .{ending}")
    if len(raw) < 500:
        raise Refused("the file is too small to be one")
    (where / kind).mkdir(parents=True, exist_ok=True)
    fitted = _fit(kind, raw, ending, where / kind / row["id"])
    item = {key: row.get(key) for key in ("kind", "id", "title", "creator", "licence", "page", "source", "tags", "width", "height", "seconds")}
    item["words"] = [row["words"]] if row.get("words") else []
    item |= {key: value for key, value in fitted.items() if value is not None}
    item |= {"bytes": (where / kind / fitted["file"]).stat().st_size, "from_sha256": hashlib.sha256(raw).hexdigest(), "at": int(time.time())}
    with _LOCK:
        stock = [old for old in _index(where) if old["id"] != item["id"]] + [item]
        most = (limit_mb if limit_mb is not None else int(os.environ.get("MAXCORE_STUDIO_STOCK_MB", LIMIT_MB) or LIMIT_MB)) * 1024 * 1024
        while len(stock) > 1 and sum(int(old.get("bytes") or 0) for old in stock) > most:
            gone = min(stock[:-1], key=lambda old: old.get("at") or 0)
            stock.remove(gone)
            try:
                (where / gone["kind"] / gone["file"]).unlink()
            except OSError:
                pass
        _save(where, stock)
    return item


def _score(item: dict, words: list) -> int:
    found_for = " ; ".join(item.get("words") or [])
    said = f"{item.get('title', '')} {' '.join(item.get('tags') or [])} {found_for}".lower()
    return sum(3 if re.search(rf"\b{re.escape(word)}", found_for) else 1 for word in words if re.search(rf"\b{re.escape(word)}", said))


def have(words: str, kind: str = "picture", where: Optional[Path] = None) -> list:
    """What the stock holds for these words, the best fit first."""
    asked = [word for word in re.findall(r"[a-z0-9']+", str(words or "").lower()) if len(word) > 2]
    scored = [(_score(item, asked), item) for item in items(kind, where)]
    return [item for score, item in sorted(scored, key=lambda pair: (-pair[0], -(pair[1].get("at") or 0))) if score > 0]


def find(words: str, kind: str = "picture", *, most: int = 1, get: Optional[Callable] = None, where: Optional[Path] = None, fetch: Optional[bool] = None) -> list:
    """Stock for these words: what is here, and when that is not enough and fetching is allowed, what a search finds, taken."""
    found = have(words, kind, where)[:most]
    if len(found) < most and (wanted() if fetch is None else fetch):
        try:
            for row in search(words, kind, most=most * 3, get=get):
                if len(found) >= most:
                    break
                if any(item["id"] == row["id"] for item in found):
                    continue
                try:
                    found.append(take(row, get=get, where=where))
                except (Refused, OSError, ValueError) as exc:
                    logger.info("[Studio] stock: %s left out: %s", row.get("title"), exc)
        except (OSError, ValueError) as exc:
            logger.info("[Studio] stock: nothing fetched for %r: %s", words, exc)
    return [{**item, "path": str((where or folder()) / item["kind"] / item["file"]), "credit": credit(item)} for item in found]


def posts_now(limit: int = 240) -> list:
    """The posts of the trend report, for counting: inside a request the report bound to it, otherwise the newest one."""
    try:
        from ai_model.generation.awareness import trend_rows
        rows = trend_rows(limit)
        if rows is not None:
            return rows
        from ai_model.awareness import current_snapshot
        snapshot = current_snapshot()
        if snapshot is None:
            return []
        return [{"text": row["text"]} for domain in snapshot.to_dict()["domains"].values() for row in domain][:limit]
    except Exception:  # awareness is not there, or has nothing: then nothing is wanted
        return []


def subjects_in(text) -> list:
    """The places and things of ``SUBJECTS`` that these words name, in the order they come."""
    said, found = str(text or "").lower(), []
    for subject, words in SUBJECTS.items():
        at = [match.start() for word in (subject, *words) for match in [re.search(rf"\b{re.escape(word)}\b", said)] if match]
        if at:
            found.append((min(at), subject))
    return [subject for _, subject in sorted(found)]


def for_film(ask, brief: str = "", *, get: Optional[Callable] = None, where: Optional[Path] = None) -> Optional[dict]:
    """What a film request asks of the stock, found: ``True`` asks for the places and things its brief names, a text or a list names
    them itself, ``{"words", "clips", "most"}`` says more. ``{"asked", "items"}``; nothing asked is None."""
    clips, most = False, 4
    if isinstance(ask, dict):
        clips, named = bool(ask.get("clips")), ask.get("words")
        try:
            most = max(1, min(8, int(ask.get("most") or 4)))
        except (TypeError, ValueError):
            most = 4
        ask = named if named else True
    if ask is True:
        words = subjects_in(brief)
    elif isinstance(ask, str):
        words = [part.strip() for part in ask.split(",") if part.strip()]
    elif isinstance(ask, (list, tuple)):
        words = [str(part).strip() for part in ask if str(part).strip()]
    else:
        return None
    words = [part[:60] for part in words if not people(part)][:4]
    items, each = [], -(-most // max(1, len(words)))
    for part in words:
        if clips:
            items += find(part, "clip", most=1, get=get, where=where)
        items += find(part, "picture", most=each, get=get, where=where)
    return {"asked": words, "items": items[:most]}


def shown(info: Optional[dict], found: dict) -> dict:
    """What a film's answer says about the stock in it: what was asked for and the works its shots show, each with its credit."""
    by_path, used = {item["path"]: item for item in found.get("items") or []}, []
    for shot in ((info or {}).get("timeline") or {}).get("video") or []:
        source = shot.get("source") or {}
        item = by_path.get(source.get("picture") or source.get("clip"))
        if item and item not in used:
            used.append(item)
    return {"asked": found.get("asked") or [], "credits": [item["credit"] for item in used],
            "used": [{key: item.get(key) for key in ("kind", "title", "creator", "licence", "page", "source")} for item in used]}


def wanted_now(posts: Optional[Iterable] = None, *, most: int = 6, least: int = 2) -> list:
    """What b-roll awareness says is wanted now: the places and things the posts of the trend report speak of most, as
    ``[{"subject", "posts"}]``. Only counts: no word of a post is kept."""
    if posts is None:
        posts = posts_now()
    count = {subject: 0 for subject in SUBJECTS}
    for post in posts or []:
        text = " ".join(str(post.get(key) or "") for key in ("text", "caption", "title", "tags")) if isinstance(post, dict) else str(post)
        text = text.lower()
        for subject, words in SUBJECTS.items():
            if any(re.search(rf"\b{re.escape(word)}\b", text) for word in words):
                count[subject] += 1
    ranked = sorted(((n, subject) for subject, n in count.items() if n >= least), key=lambda pair: (-pair[0], pair[1]))
    return [{"subject": subject, "posts": n} for n, subject in ranked[:most]]


def lead(posts: Optional[Iterable] = None, *, get: Optional[Callable] = None, where: Optional[Path] = None, per: int = PER_SUBJECT,
         kinds: tuple = ("picture",)) -> dict:
    """Fetches ahead of time what awareness says is wanted now: for each subject, up to ``per`` works of each kind that are not here
    yet. Says what it added and what it looked for."""
    added, looked = [], wanted_now(posts)
    for want in looked:
        for kind in kinds:
            here = have(want["subject"], kind, where)
            if len(here) >= per:
                continue
            for item in find(want["subject"], kind, most=per, get=get, where=where, fetch=True):
                if not any(item["id"] == old["id"] for old in here):
                    added.append({"subject": want["subject"], "kind": kind, "title": item["title"], "licence": item["licence"]})
    return {"wanted": looked, "added": added}


def status(where: Optional[Path] = None) -> dict:
    stock = items("", where)
    return {"wanted": wanted(), "items": len(stock), "megabytes": round(sum(int(item.get("bytes") or 0) for item in stock) / 1e6, 1),
            "kinds": {kind: sum(1 for item in stock if item["kind"] == kind) for kind in KINDS}, "sources": sorted({item.get("source") or "" for item in stock})}


_stop: Optional[threading.Event] = None


def run(stop: threading.Event, *, first_after: float = START_AFTER_SECONDS) -> None:
    """Now and then, fetches what awareness says is wanted. Stops when told to; a failure waits for the next turn."""
    wait = first_after
    while not stop.wait(wait):
        wait = AGAIN_SECONDS
        try:
            told = lead()
            if told["added"]:
                logger.info("[Studio] stock: %d works added for %s", len(told["added"]), ", ".join(want["subject"] for want in told["wanted"]))
        except Exception as exc:  # the stock is an extra: nothing may fall over it
            logger.warning("[Studio] stock: %s", exc)


def start() -> bool:
    """Starts fetching in the background, once, when this server wants stock."""
    global _stop
    if _stop is not None or not wanted():
        return False
    _stop = threading.Event()
    threading.Thread(target=run, args=(_stop,), name="studio-stock", daemon=True).start()
    return True


def stop() -> None:
    global _stop
    if _stop is not None:
        _stop.set()
        _stop = None
