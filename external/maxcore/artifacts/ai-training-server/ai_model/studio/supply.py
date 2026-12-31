"""Real light, real surfaces and real objects for the model's camera, from free collections.

The camera (``core/src/photo.js``) calculates a photograph from a scene. What makes it look real is what it was
measured from: photographed surroundings with their true brightness, photographed surfaces, scanned objects. This
module fetches a small stock of them, checks every file, turns it into a form the camera reads and keeps the credits.

Three collections, all given to everyone under CC0 1.0 (no conditions, commercial use included):

* surroundings  huggingface.co/datasets/leodriesch/open-hdri-1k: 1024 x 512 EXR with licence, author and SHA-256 per file
* surfaces      ambientcg.com: color and roughness maps with their real size in centimetres
* objects       huggingface.co/datasets/codepawl/smithsonian-3d-glb: scans from Smithsonian Open Access

A collection's word is not enough: a row without a CC0 licence is left alone, and so are people. No faces, busts,
masks or remains; the camera photographs things and places. More rows can come from PDIM's dataset finder
(``MAXCORE_DATASET_FINDER_URL``); they pass the same checks.

Nothing waits for this. Without network or stock the camera uses the sixteen surroundings and the calculated
surfaces it was delivered with.
"""
from __future__ import annotations

from contextlib import contextmanager
import csv
import hashlib
import io
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Callable, Iterable, Optional
import zipfile

logger = logging.getLogger("maxcore.studio")
FOLDER = "MAXCORE_CAMERA_SUPPLY_DIR"
HDRI = "https://huggingface.co/datasets/leodriesch/open-hdri-1k"
SMITHSONIAN = "https://huggingface.co/datasets/codepawl/smithsonian-3d-glb"
AMBIENT = "https://ambientcg.com/api/v2/full_json"
# How many of each the stock holds, and how much of the disk it may use.
WANTED = {"light": 28, "surface": 24, "object": 10}
LIMIT_MB = 400
KINDS = tuple(WANTED)
LIGHTS = ("window", "soft", "sunset", "sun", "night")
AGAIN_SECONDS = 24 * 3600
START_AFTER_SECONDS = 180

_FREE = re.compile(r"^(?:cc[- ]?0(?:[- ]?1\.0)?|cc[- ]?zero|public[- ]domain(?: dedication)?|"
                   r"https?://creativecommons\.org/publicdomain/(?:zero|mark)/1\.0/?)$", re.I)
_PEOPLE = re.compile(r"\b(?:faces?|heads?|busts?|portraits?|masks?|mumm\w*|skulls?|crani\w*|skelet\w*|bones?|mandibles?|"
                     r"femurs?|teeth|tooth|remains|coffins?|burials?|bod(?:y|ies)|statues?|statuettes?|figures?|figurines?|"
                     r"sculptures?|deit\w*|buddhas?|jesus|saints?|president\w*|person|people|man|woman|men|women|child\w*|"
                     r"dolls?|puppets?|effig\w*)\b", re.I)
_WEAPONS = re.compile(r"\b(?:guns?|rifles?|pistols?|revolvers?|muskets?|swords?|daggers?|knif\w*|knives|weapons?|bombs?|missiles?|"
                      r"grenades?|cannons?|bullets?)\b", re.I)
# What a music page may want in a picture. The words are also how a request finds the object.
_OBJECTS = ("violin", "guitar", "banjo", "ukulele", "mandolin", "harp", "cello", "piano", "accordion", "harmonica", "trumpet",
            "cornet", "trombone", "tuba", "saxophone", "clarinet", "flute", "drum", "tambourine", "cymbal", "bell", "phonograph",
            "gramophone", "radio", "microphone", "jukebox", "turntable", "synthesizer", "telephone", "camera", "typewriter",
            "lamp", "lantern", "vase", "bowl", "teapot", "clock", "hat", "boots", "shoe", "bicycle", "globe", "trophy")


class Refused(ValueError):
    """This item is not free, not fit or not whole. The next one is tried."""


def free(licence) -> bool:
    """Only what is given to everyone without conditions. Unknown is not free."""
    return bool(_FREE.match(" ".join(str(licence or "").strip().split())))


def wanted() -> bool:
    return os.environ.get("MAXCORE_CAMERA_SUPPLY", "on").strip().lower() not in {"0", "off", "false", "no"}


def folder() -> Path:
    configured = os.environ.get(FOLDER, "").strip()
    if configured:
        path = Path(configured)
        if not path.is_absolute():
            raise ValueError(f"{FOLDER} must be an absolute path")
    else:
        from .training import state_directory
        path = state_directory() / "camera-supply"
    path.mkdir(parents=True, exist_ok=True)
    return path


def items(kind: str = "", where: Optional[Path] = None) -> list:
    try:
        stock = json.loads(((where or folder()) / "manifest.json").read_text(encoding="utf-8"))["items"]
    except (OSError, ValueError, KeyError, TypeError):
        return []
    return [item for item in stock if isinstance(item, dict) and (not kind or item.get("kind") == kind)]


def _get(url: str, *, most: int, seconds: float = 90) -> bytes:
    from ai_model.native_analysis.safe_http import fetch_bytes
    data, answer = fetch_bytes(url, max_bytes=most, deadline_seconds=seconds, max_redirects=6,
                               allowed_content_types=("application", "image", "text", "binary", "model"))
    if answer.content_type == "text/html" or data[:256].lstrip()[:14].lower() in (b"<!doctype html", b"<!doctype html>"):
        raise Refused("a web page came instead of the file")
    return data


# ── Surroundings ─────────────────────────────────────────────────────────────

def read_light(raw: bytes, ffmpeg: str = "ffmpeg"):
    """An EXR or Radiance file as height x width x 3 floats, true brightness kept."""
    import numpy as np
    kind = ".exr" if raw[:4] == b"\x76\x2f\x31\x01" else ".hdr" if raw[:2] == b"#?" else ""
    if not kind:
        raise Refused("neither EXR nor Radiance HDR")
    with tempfile.TemporaryDirectory(prefix="camera-light-") as desk:
        source, out = Path(desk) / f"in{kind}", Path(desk) / "out"
        source.write_bytes(raw)
        done = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source), "-frames:v", "1",
                               "-vf", "scale=1024:512:flags=area", "-f", "rawvideo", "-pix_fmt", "gbrpf32le", str(out)],
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
        if done.returncode or not out.is_file():
            raise Refused(f"unreadable: {done.stderr.decode('utf-8', 'replace').strip()[-160:]}")
        planes = np.fromfile(out, "<f4")
    if planes.size != 1024 * 512 * 3:
        raise Refused("another size than expected")
    green, blue, red = planes.reshape(3, 512, 1024)
    return np.stack([red, green, blue], axis=-1)


def judge_light(pixels, hint: str = "") -> str:
    """Which light of the camera a surrounding gives, from its measured brightness; its words only settle ties."""
    import numpy as np
    if not np.isfinite(pixels).all() or float(pixels.min()) < -0.01:
        raise Refused("broken numbers")
    height, width = pixels.shape[:2]
    bright = np.clip(pixels, 0, None) @ np.array([0.2126, 0.7152, 0.0722], pixels.dtype)
    area = np.sin(np.pi * (np.arange(height) + 0.5) / height)[:, None] * np.ones((1, width))
    area = area / area.sum()
    mean = float((bright * area).sum())
    if mean <= 0:
        raise Refused("black")
    order = np.argsort(bright, axis=None)[::-1]
    share, energy = np.cumsum(area.ravel()[order]), np.cumsum((bright * area).ravel()[order])
    spot = float(energy[np.searchsorted(share, 0.0005)] / energy[-1])   # the sun, or a bare lamp
    windows = float(energy[np.searchsorted(share, 0.02)] / energy[-1])  # windows and lamps together
    if spot < 0.004 and float(bright.max()) < mean * 6:
        raise Refused("cut off at white: it gives no light")
    median = float(np.median(bright))
    row = int(order[0]) // width
    height_of_sun = 90 - 180 * (row + 0.5) / height
    sky = pixels[: height // 3]
    blue = float(np.median(sky[..., 2]) / (np.median(sky[..., 0]) + 1e-9))
    glow = pixels.reshape(-1, 3)[order[: max(16, int(np.searchsorted(share, 0.0005)))]].sum(axis=0)
    warm = float(glow[0] / (glow[2] + 1e-9))  # the color of the sun itself
    words = hint.lower()
    if re.search(r"\bnight\b|midnight", words) or (median < mean * 0.03 and windows > 0.6):
        return "night"
    if re.search(r"sunset|sunrise|dawn|dusk|golden", words) or (blue > 1.02 and height_of_sun < 14 and warm > 1.35):
        return "sunset"
    if re.search(r"studio", words):
        return "soft"
    inside = re.search(r"indoor|interior|room|hall|church|office|warehouse|factory", words)
    if not inside and spot > 0.12 and height_of_sun > 14:
        return "sun"
    return "window" if inside and windows > 0.25 else "soft"


def write_light(pixels, out: Path) -> None:
    """Radiance RGBE, the form the camera reads."""
    import numpy as np
    color = np.clip(pixels, 0, 60000).astype(np.float64)
    top = color.max(axis=-1)
    exponent = np.where(top > 1e-32, np.floor(np.log2(np.maximum(top, 1e-32))) + 1, 0)
    scale = np.where(top > 1e-32, np.ldexp(1.0, (8 - exponent).astype(int)), 0)
    coded = np.zeros((*top.shape, 4), np.uint8)
    coded[..., :3] = np.minimum(255, color * scale[..., None])
    coded[..., 3] = np.where(top > 1e-32, exponent + 128, 0)
    height, width = top.shape
    lines = [b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y %d +X %d\n" % (height, width)]
    for y in range(height):
        lines.append(bytes((2, 2, width >> 8, width & 255)))
        for channel in range(4):
            row = coded[y, :, channel].tobytes()
            for start in range(0, width, 128):
                part = row[start:start + 128]
                lines.append(bytes((len(part),)) + part)
    out.write_bytes(b"".join(lines))


def light_rows(get=_get) -> list:
    """Rows of the collection's own list, CC0 only, from libraries that make their surroundings themselves."""
    rows = []
    for name in ("train.csv", "validation.csv", "test.csv"):
        text = get(f"{HDRI}/resolve/main/{name}", most=24 * 1024 * 1024).decode("utf-8", "replace")
        for row in csv.DictReader(io.StringIO(text)):
            path, source = str(row.get("file_path") or ""), str(row.get("source") or "").lower()
            if (not free(row.get("license")) or not re.fullmatch(r"[\w./+-]+\.exr", path) or ".." in path
                    or not re.search(r"poly\s*haven|ambient\s*cg|open\s*hdri|cgees", source)):
                continue
            rows.append({"kind": "light", "id": str(row.get("id") or path), "url": f"{HDRI}/resolve/main/{path}",
                         "sha256": str(row.get("sha256") or "").lower(), "title": str(row.get("id") or "").replace("_", " "),
                         "author": row.get("author") or "", "page": row.get("source_url") or HDRI, "licence": "CC0-1.0",
                         "hint": " ".join(str(row.get(k) or "") for k in ("category", "lighting", "tags", "id")).replace("_", " ")})
    return rows


def make_light(row: dict, raw: bytes, out: Path) -> dict:
    pixels = read_light(raw)
    light = judge_light(pixels, row.get("hint", ""))
    write_light(pixels, out.with_suffix(".hdr"))
    return {"file": out.with_suffix(".hdr").name, "suits": [light]}


# ── Surfaces ─────────────────────────────────────────────────────────────────
# The camera's surfaces that a photographed one can stand in for, by the collection's categories.
_SURFACES = (("wood", r"wood|plank"), ("marble", r"marble"), ("concrete", r"concrete"), ("fabric", r"fabric|cloth"),
             ("leather", r"leather"), ("terrazzo", r"terrazzo"), ("asphalt", r"asphalt|road"), ("sand", r"\bsand\b"))


def surface_rows(get=_get) -> list:
    from urllib.parse import urlencode
    rows = []
    for family, words in _SURFACES:
        ask = urlencode({"type": "Material", "q": family, "sort": "Popular", "limit": 30,
                         "include": "downloadData,dimensionsData,displayData,tagData"})
        try:
            found = json.loads(get(f"{AMBIENT}?{ask}", most=16 * 1024 * 1024)).get("foundAssets") or []
        except (Refused, ValueError, OSError) as exc:
            logger.info("[Camera supply] %s surfaces not listed: %s", family, exc)
            continue
        for asset in found:
            name = str(asset.get("assetId") or "")
            if not re.fullmatch(r"\w{3,60}", name) or not re.search(words, f"{asset.get('displayCategory')} {name}", re.I):
                continue
            files = (((asset.get("downloadFolders") or {}).get("default") or {}).get("downloadFiletypeCategories") or {}).get("zip") or {}
            pick = next((f for f in files.get("downloads") or [] if f.get("attribute") == "1K-JPG"), None)
            link = str((pick or {}).get("fullDownloadPath") or "")
            if not link.startswith("https://ambientcg.com/"):
                continue
            size = float(asset.get("dimensionX") or 0)
            rows.append({"kind": "surface", "id": f"acg-{name}", "url": link, "title": asset.get("displayName") or name,
                         "author": "ambientCG", "page": f"https://ambientcg.com/a/{name}", "licence": "CC0-1.0",
                         "family": family, "centimetres": size if 5 <= size <= 1000 else 0})
    return rows


def make_surface(row: dict, raw: bytes, out: Path) -> dict:
    import numpy as np
    from PIL import Image
    pictures = {}
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as pack:
            for info in pack.infolist()[:60]:
                part = re.search(r"_(Color|Roughness)\.(?:jpe?g|png)$", info.filename, re.I)
                if part and info.file_size < 40 * 1024 * 1024:
                    with Image.open(io.BytesIO(pack.read(info))) as image:
                        pictures[part.group(1).lower()] = np.asarray(image.convert("RGB").resize((1024, 1024), Image.LANCZOS))
    except (zipfile.BadZipFile, OSError) as exc:
        raise Refused(f"unreadable: {exc}") from exc
    if "color" not in pictures:
        raise Refused("no color picture inside")
    color = pictures["color"]
    if float(color.std()) < 1.5:
        raise Refused("one flat color")
    red, green, blue = (float(color[..., c].mean()) / 255 for c in range(3))
    bright = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    suits = {"wood": ["ash"] if bright < 0.24 else ["walnut"] if bright < 0.46 else ["oak"],
             "marble": ["blackmarble"] if bright < 0.35 else ["marble"],
             "concrete": ["darkconcrete"] if bright < 0.36 else ["concrete"],
             "fabric": ["denim"] if blue > red * 1.12 else ["velvet"] if bright < 0.25 else ["linen"],
             }.get(row["family"], [row["family"]])
    rough = float(pictures["roughness"].mean()) / 255 if "roughness" in pictures else 0.6
    target = out.with_suffix(".ppm")
    target.write_bytes(b"P6\n1024 1024\n255\n" + color.tobytes())
    return {"file": target.name, "suits": suits, "rough": round(max(0.08, min(1.0, rough)), 3),
            "centimetres": row.get("centimetres") or 100, "bright": round(bright, 3)}


# ── Objects ──────────────────────────────────────────────────────────────────

def _strings(value) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for part in value.values():
            yield from _strings(part)
    elif isinstance(value, list):
        for part in value:
            yield from _strings(part)


def object_names(title: str) -> list:
    """The things a title names, or nothing when it is about people or weapons."""
    if _PEOPLE.search(title) or _WEAPONS.search(title):
        return []
    return [name for name in _OBJECTS if re.search(rf"\b{name}s?\b", title, re.I)]


def object_rows(get=_get) -> list:
    rows = []
    for line in get(f"{SMITHSONIAN}/resolve/main/metadata.jsonl", most=64 * 1024 * 1024).decode("utf-8", "replace").splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        title = str(entry.get("title") or entry.get("name") or "")
        names = object_names(title)
        licence = entry.get("license") or entry.get("licence")
        # The uncompressed copy: plain numbers that need no further program to read.
        path = next((text for text in _strings(entry) if re.fullmatch(r"engine/[\w./-]+\.glb", text) and ".." not in text), "")
        triangles = next((int(entry[k]) for k in ("triangles", "triangle_count", "faces") if isinstance(entry.get(k), (int, float))), 0)
        if not names or not path or not free(licence) or triangles > 400_000:
            continue
        author = entry.get("authors") or entry.get("author") or "Smithsonian Institution"
        rows.append({"kind": "object", "id": Path(path).stem, "url": f"{SMITHSONIAN}/resolve/main/{path}", "title": title[:140],
                     "author": ", ".join(author)[:200] if isinstance(author, list) else str(author)[:200],
                     "page": SMITHSONIAN, "licence": "CC0-1.0", "names": names})
    return rows


_SIZES = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
_PARTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_model(raw: bytes) -> list:
    """A binary glTF file as parts: points, normals, texture places, corners, and a color or picture for each."""
    import numpy as np
    from PIL import Image
    if raw[:4] != b"glTF" or len(raw) < 28:
        raise Refused("not a binary glTF file")
    chunks, at = {}, 12
    while at + 8 <= len(raw):
        size, name = int.from_bytes(raw[at:at + 4], "little"), raw[at + 4:at + 8]
        chunks.setdefault(name, raw[at + 8:at + 8 + size])
        at += 8 + size
    try:
        scene, data = json.loads(chunks[b"JSON"]), chunks.get(b"BIN\0", b"")
    except (KeyError, ValueError) as exc:
        raise Refused("damaged") from exc
    needs = set(scene.get("extensionsRequired") or []) - {"KHR_mesh_quantization", "EXT_texture_webp", "KHR_texture_transform",
                                                          "KHR_materials_unlit"}
    if needs:
        raise Refused(f"packed with {', '.join(sorted(needs))}")

    def piece(number):
        view = scene["bufferViews"][number]
        if view.get("buffer", 0) != 0:
            raise Refused("parts are missing")
        start = view.get("byteOffset", 0)
        return data[start:start + view["byteLength"]], view.get("byteStride")

    def numbers(index):
        entry = scene["accessors"][index]
        if entry.get("sparse") or "bufferView" not in entry:
            raise Refused("an unusual form")
        kind, wide, count = np.dtype(_SIZES[entry["componentType"]]), _PARTS[entry["type"]], entry["count"]
        block, stride = piece(entry["bufferView"])
        block = block[entry.get("byteOffset", 0):]
        if stride and stride != kind.itemsize * wide:
            if (count - 1) * stride + kind.itemsize * wide > len(block):
                raise Refused("damaged")
            rows = np.lib.stride_tricks.as_strided(np.frombuffer(block, np.uint8), (count, kind.itemsize * wide), (stride, 1))
            values = np.frombuffer(np.ascontiguousarray(rows).tobytes(), kind).reshape(count, wide)
        else:
            values = np.frombuffer(block, kind, count * wide).reshape(count, wide)
        if entry.get("normalized") and kind.kind in "iu":
            values = np.maximum(values.astype(np.float32) / np.iinfo(kind).max, -1)
        return values

    def picture(material):
        look = material.get("pbrMetallicRoughness") or {}
        factor, texture = look.get("baseColorFactor") or [1, 1, 1, 1], look.get("baseColorTexture")
        image = None
        if texture is not None:
            entry = scene["textures"][texture["index"]]
            source = ((entry.get("extensions") or {}).get("EXT_texture_webp") or {}).get("source", entry.get("source"))
            if source is not None and "bufferView" in scene["images"][source]:
                with Image.open(io.BytesIO(piece(scene["images"][source]["bufferView"])[0])) as opened:
                    opened.draft("RGB", (1024, 1024))
                    image = opened.convert("RGB")
                    image.thumbnail((1024, 1024), Image.LANCZOS)
                    image = np.clip(np.asarray(image, np.float32) * np.array(factor[:3], np.float32), 0, 255).astype(np.uint8)
        return {"color": [float(c) for c in factor[:3]], "image": image,
                "rough": float(look.get("roughnessFactor", 1.0)) if "metallicRoughnessTexture" not in look else 0.55,
                "metal": 0.0 if "metallicRoughnessTexture" in look or texture is not None else float(look.get("metallicFactor", 1.0))}

    def turn(node):
        if "matrix" in node:
            return np.array(node["matrix"], np.float64).reshape(4, 4).T
        x, y, z, w = node.get("rotation") or (0, 0, 0, 1)
        matrix = np.eye(4)
        matrix[:3, :3] = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                                   [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                                   [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]) @ np.diag(node.get("scale") or (1, 1, 1))
        matrix[:3, 3] = node.get("translation") or (0, 0, 0)
        return matrix

    parts, nodes = [], scene.get("nodes") or []

    def walk(number, place, depth=0):
        if depth > 32:
            raise Refused("damaged")
        node = nodes[number]
        place = place @ turn(node)
        if "mesh" in node:
            for form in scene["meshes"][node["mesh"]]["primitives"]:
                if form.get("mode", 4) != 4 or "POSITION" not in form["attributes"]:
                    continue
                points = numbers(form["attributes"]["POSITION"])[:, :3].astype(np.float64)
                corners = (numbers(form["indices"]).ravel().astype(np.int64) if "indices" in form else np.arange(len(points)))
                corners = corners[: len(corners) // 3 * 3]
                if not len(corners) or corners.max() >= len(points):
                    raise Refused("damaged")
                points = points @ place[:3, :3].T + place[:3, 3]
                if "NORMAL" in form["attributes"]:
                    normals = numbers(form["attributes"]["NORMAL"])[:, :3].astype(np.float64) @ np.linalg.pinv(place[:3, :3])
                else:
                    a, b, c = (points[corners[i::3]] for i in range(3))
                    faces, normals = np.cross(b - a, c - a), np.zeros_like(points)
                    for i in range(3):
                        np.add.at(normals, corners[i::3], faces)
                normals = normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
                where = (numbers(form["attributes"]["TEXCOORD_0"])[:, :2].astype(np.float64)
                         if "TEXCOORD_0" in form["attributes"] else np.zeros((len(points), 2)))
                material = scene["materials"][form["material"]] if "material" in form else {}
                parts.append({"P": points, "N": normals, "U": where, "I": corners, **picture(material)})
        for child in node.get("children") or []:
            walk(child, place, depth + 1)

    roots = (scene.get("scenes") or [{"nodes": list(range(len(nodes)))}])[scene.get("scene", 0)].get("nodes") or []
    try:
        for root in roots:
            walk(root, np.eye(4))
    except (KeyError, IndexError, ValueError, TypeError) as exc:
        if isinstance(exc, Refused):
            raise
        raise Refused("damaged") from exc
    if not parts:
        raise Refused("nothing to see inside")
    return parts


def write_model(parts: list, out: Path) -> dict:
    """The camera's own form: a line of JSON, then the numbers. Standing on the table, its longest side one long."""
    import numpy as np
    if len(parts) > 6:
        raise Refused("too many parts")
    triangles = sum(len(part["I"]) // 3 for part in parts)
    if not 50 <= triangles <= 400_000:
        raise Refused(f"{triangles} triangles")
    points = np.concatenate([part["P"] for part in parts])
    low, high = points.min(axis=0), points.max(axis=0)
    if not np.isfinite(points).all() or float((high - low).max()) <= 0:
        raise Refused("no size")
    scale, middle = 1 / float((high - low).max()), np.array([(low[0] + high[0]) / 2, low[1], (low[2] + high[2]) / 2])
    blobs, head, at = [], [], 0

    def add(values):
        nonlocal at
        data = values.tobytes()
        data += b"\0" * (-len(data) % 4)
        blobs.append(data)
        at += len(data)
        return [at - len(data), int(values.size)]

    for part in parts:
        entry = {"P": add(((part["P"] - middle) * scale).astype("<f4")), "N": add(part["N"].astype("<f4")),
                 "U": add(part["U"].astype("<f4")), "I": add(part["I"].astype("<i4")),
                 "color": part["color"], "rough": round(max(0.05, min(1.0, part["rough"])), 3), "metal": round(part["metal"], 3)}
        if part["image"] is not None:
            entry["image"] = {"w": part["image"].shape[1], "h": part["image"].shape[0], "d": add(part["image"])}
        head.append(entry)
    text = json.dumps({"parts": head}).encode()
    text += b" " * (-len(text) % 4)
    out.write_bytes(b"MESH" + len(text).to_bytes(4, "little") + text + b"".join(blobs))
    return {"triangles": triangles, "size": [round(float(v), 4) for v in (high - low) * scale]}


def make_object(row: dict, raw: bytes, out: Path) -> dict:
    target = out.with_suffix(".mesh")
    try:
        return {**write_model(read_model(raw), target), "file": target.name, "names": row["names"]}
    except (OSError, SyntaxError) as exc:  # Pillow's words for a damaged picture
        raise Refused(f"unreadable: {exc}") from exc


# ── The finder's rows ────────────────────────────────────────────────────────

def finder_rows(get=_get) -> list:
    """Single files that PDIM's dataset finder has cleared, if this server is told where the finder runs."""
    base = os.environ.get("MAXCORE_DATASET_FINDER_URL", "").strip().rstrip("/")
    if not base:
        return []
    rows = []
    for entry in json.loads(get(f"{base}/api/datasets/supply", most=8 * 1024 * 1024)).get("files") or []:
        kind, title = entry.get("kind"), str(entry.get("title") or "")
        if kind not in ("light", "object") or not free(entry.get("licence")) or not str(entry.get("url") or "").startswith("https://"):
            continue
        names = object_names(title) if kind == "object" else []
        if kind == "object" and not names:
            continue
        rows.append({"kind": kind, "id": str(entry.get("id") or entry["url"]), "url": entry["url"], "title": title[:140],
                     "author": str(entry.get("author") or "")[:200], "page": str(entry.get("page") or "")[:400],
                     "licence": "CC0-1.0", "hint": title, "names": names, "sha256": str(entry.get("sha256") or "").lower()})
    return rows


# ── The stock ────────────────────────────────────────────────────────────────

_LISTS: dict = {"light": light_rows, "surface": surface_rows, "object": object_rows}
_MAKERS: dict = {"light": make_light, "surface": make_surface, "object": make_object}
_BIGGEST = {"light": 24 * 1024 * 1024, "surface": 60 * 1024 * 1024, "object": 60 * 1024 * 1024}
_state = {"running": False, "last_run": None, "added": 0, "refused": 0, "error": None}
_lock = threading.Lock()


def _name(row: dict) -> str:
    plain = re.sub(r"[^a-z0-9]+", "-", str(row["id"]).lower()).strip("-")[:48] or "item"
    return f"{plain}-{hashlib.sha256(row['url'].encode()).hexdigest()[:8]}"


def _full(kind: str, made: dict, stock: list, wanted_now: dict) -> bool:
    """Every light and surface gets its share before one gets more."""
    if kind == "object":
        return any(set(made["names"]) & set(item.get("names") or []) for item in stock if item["kind"] == kind)
    sorts = {"light": len(LIGHTS), "surface": 12}[kind]
    most = max(1, math.ceil(wanted_now[kind] / sorts) + 1)
    return sum(made["suits"][0] in (item.get("suits") or []) for item in stock if item["kind"] == kind) >= most


def fill(*, get: Callable = _get, wanted_now: Optional[dict] = None, limit_mb: Optional[int] = None,
         stop: Optional[threading.Event] = None, tries: int = 6) -> dict:
    """Bring the stock up to its size. One bad file never stops it; nothing half done is ever seen by the camera."""
    want = {**WANTED, **(wanted_now or {})}
    limit = (limit_mb or int(os.environ.get("MAXCORE_CAMERA_SUPPLY_MB", "") or LIMIT_MB)) * 1024 * 1024
    where, added, refused, errors = folder(), 0, 0, []
    stock = [item for item in items(where=where) if (where / item["kind"] / item["file"]).is_file()]
    used = sum((where / item["kind"] / item["file"]).stat().st_size for item in stock)
    try:
        extra = finder_rows(get)
    except Exception as exc:
        extra = []
        errors.append(f"finder: {type(exc).__name__}: {exc}")
    for kind in KINDS:
        have = sum(item["kind"] == kind for item in stock)
        if have >= want[kind] or (stop and stop.is_set()):
            continue
        try:
            rows = _LISTS[kind](get)
        except Exception as exc:
            rows = []
            errors.append(f"{kind}: {type(exc).__name__}: {exc}")
        known = {item["id"] for item in stock}
        rows = [row for row in [*(r for r in extra if r["kind"] == kind), *rows] if _name(row) not in known and free(row["licence"])]
        rows.sort(key=lambda row: hashlib.sha256(row["url"].encode()).digest())
        (where / kind).mkdir(exist_ok=True)
        for row in rows[: want[kind] * tries]:
            if have >= want[kind] or used >= limit or (stop and stop.is_set()):
                break
            name = _name(row)
            try:
                with tempfile.TemporaryDirectory(prefix="camera-supply-") as desk:
                    raw = get(row["url"], most=_BIGGEST[kind])
                    if row.get("sha256") and hashlib.sha256(raw).hexdigest() != row["sha256"]:
                        raise Refused("not the file that the list describes")
                    made = _MAKERS[kind](row, raw, Path(desk) / name)
                    if _full(kind, made, stock, want):
                        continue
                    size = (Path(desk) / made["file"]).stat().st_size
                    part = where / kind / f".{made['file']}.part"
                    shutil.copyfile(Path(desk) / made["file"], part)
                    os.replace(part, where / kind / made["file"])
            except Exception as exc:
                refused += 1
                logger.info("[Camera supply] %s left out: %s", row["id"], exc)
                continue
            stock.append({"id": name, "kind": kind, **made, "title": str(row["title"])[:140], "author": str(row["author"])[:200],
                          "page": str(row["page"])[:400], "licence": row["licence"], "added_at": time.time()})
            _save(where, stock)
            have, used, added = have + 1, used + size, added + 1
    result = {"added": added, "refused": refused, "stock": {kind: sum(item["kind"] == kind for item in stock) for kind in KINDS},
              "megabytes": round(used / 1048576, 1), "error": "; ".join(errors)[:500] or None}
    return result


def _save(where: Path, stock: list) -> None:
    part = where / ".manifest.json.part"
    part.write_text(json.dumps({"version": 1, "items": stock}, indent=1), encoding="utf-8")
    os.replace(part, where / "manifest.json")
    credits = "".join(f"{item['kind']}: {item['title']} by {item['author'] or 'unknown'} ({item['licence']}) {item['page']}\n" for item in stock)
    (where / "CREDITS.txt").write_text(credits, encoding="utf-8")


def status() -> dict:
    with _lock:
        state = dict(_state)
    try:
        stock = items()
    except (OSError, ValueError):
        stock = []
    return {"enabled": wanted(), **state, "stock": {kind: sum(item["kind"] == kind for item in stock) for kind in KINDS},
            "wanted": dict(WANTED)}


@contextmanager
def _alone():
    """Several server processes share one stock; one of them fills it."""
    import fcntl
    with open(folder() / ".lock", "w") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        yield True


def run(stop: threading.Event, *, first_after: float = START_AFTER_SECONDS) -> None:
    """The keeper of the stock: fills it soon after the start and looks again once a day."""
    if stop.wait(first_after):
        return
    while True:
        try:
            with _lock:
                _state["running"] = True
            with _alone() as first:
                result = fill(stop=stop) if first else None
            with _lock:
                _state.update(running=False, last_run=time.time())
                if result:
                    _state.update(added=_state["added"] + result["added"], refused=result["refused"], error=result["error"])
            if result:
                logger.info("[Camera supply] %s", result)
        except Exception as exc:
            with _lock:
                _state.update(running=False, last_run=time.time(), error=f"{type(exc).__name__}: {exc}")
            logger.warning("[Camera supply] %s", exc)
        if stop.wait(AGAIN_SECONDS):
            return


_stop = threading.Event()
_thread: Optional[threading.Thread] = None


def start() -> bool:
    """Once per server. The folder's name goes to the model's processes, which read the stock as it grows."""
    global _thread
    if not wanted():
        return False
    with _lock:
        if _thread and _thread.is_alive():
            return True
        try:
            os.environ[FOLDER] = str(folder())
        except (OSError, ValueError) as exc:
            _state["error"] = str(exc)
            return False
        _stop.clear()
        _thread = threading.Thread(target=run, args=(_stop,), name="camera-supply", daemon=True)
        _thread.start()
    return True


def stop() -> None:
    _stop.set()
