"""The camera's stock of real light, surfaces and objects: what gets in, what stays out, and that the camera uses it."""
import hashlib
import io
import json
import subprocess
import zipfile

import numpy as np
import pytest
from PIL import Image

from ai_model import studio
from ai_model.studio import engine as engines, supply
from ai_model.studio.engine import Engine
from ai_model.studio.supply import Refused, free


def room(sun=0.0, height=0.0, warm=1.0, night=False):
    """A made-up surrounding: sky, ground and a sun, in true brightness."""
    y, x = np.mgrid[0:512, 0:1024].astype(np.float32)
    up = 90 - 180 * (y + 0.5) / 512
    level = 0.002 if night else 1.0
    picture = np.where((up > 0)[..., None], np.array([0.5, 0.7, 1.0], np.float32), np.array([0.3, 0.27, 0.22], np.float32)) * level
    disc = np.exp(-(((x - 300) / 4) ** 2 + ((up - height) / 0.8) ** 2))
    return (picture + disc[..., None] * sun * np.array([warm, 1.0, 1.0 / warm], np.float32)).astype(np.float32)


def exr(pixels, tmp_path):
    raw, out = tmp_path / "in.f32", tmp_path / "out.exr"
    np.stack([pixels[..., 1], pixels[..., 2], pixels[..., 0]]).astype("<f4").tofile(raw)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gbrpf32le", "-s", "1024x512",
                    "-i", str(raw), "-frames:v", "1", str(out)], check=True)
    return out.read_bytes()


def surface_zip(color=(120, 80, 50)):
    noise = np.random.default_rng(1).integers(-25, 25, (256, 256, 1))
    picture = np.clip(np.array(color) + noise, 0, 255).astype(np.uint8)
    pack = io.BytesIO()
    with zipfile.ZipFile(pack, "w") as z:
        for name, image in (("Wood01_1K-JPG_Color.jpg", picture), ("Wood01_1K-JPG_Roughness.jpg", np.full((64, 64, 3), 102, np.uint8))):
            data = io.BytesIO()
            Image.fromarray(image).save(data, "JPEG", quality=92)
            z.writestr(name, data.getvalue())
    return pack.getvalue()


def ball(required=()):
    """A small sphere with a picture on it, as a binary glTF file."""
    rows, columns = 24, 32
    theta, phi = np.meshgrid(np.linspace(0, np.pi, rows + 1), np.linspace(0, 2 * np.pi, columns + 1), indexing="ij")
    points = np.stack([np.sin(theta) * np.cos(phi), np.cos(theta), np.sin(theta) * np.sin(phi)], -1).reshape(-1, 3).astype("<f4")
    places = np.stack([phi / 2 / np.pi, theta / np.pi], -1).reshape(-1, 2).astype("<f4")
    a = (np.arange(rows)[:, None] * (columns + 1) + np.arange(columns)).ravel()
    corners = np.stack([a, a + 1, a + columns + 1, a + 1, a + columns + 2, a + columns + 1], -1).ravel().astype("<u2")
    picture = io.BytesIO()
    Image.new("RGB", (32, 32), (180, 60, 40)).save(picture, "PNG")
    blobs, views, data = [points.tobytes(), places.tobytes(), corners.tobytes(), picture.getvalue()], [], b""
    for blob in blobs:
        views.append({"buffer": 0, "byteOffset": len(data), "byteLength": len(blob)})
        data += blob + b"\0" * (-len(blob) % 4)
    scene = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
             "nodes": [{"mesh": 0, "scale": [2, 4, 2], "translation": [5, 5, 5]}], "extensionsRequired": list(required),
             "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 0, "TEXCOORD_0": 1}, "indices": 2, "material": 0}]}],
             "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "roughnessFactor": 0.4}}],
             "textures": [{"source": 0}], "images": [{"bufferView": 3, "mimeType": "image/png"}], "buffers": [{"byteLength": len(data)}],
             "bufferViews": views, "accessors": [
                 {"bufferView": 0, "componentType": 5126, "count": len(points), "type": "VEC3"},
                 {"bufferView": 1, "componentType": 5126, "count": len(places), "type": "VEC2"},
                 {"bufferView": 2, "componentType": 5123, "count": len(corners), "type": "SCALAR"}]}
    text = json.dumps(scene).encode()
    text += b" " * (-len(text) % 4)
    body = len(text).to_bytes(4, "little") + b"JSON" + text + len(data).to_bytes(4, "little") + b"BIN\0" + data
    return b"glTF" + (2).to_bytes(4, "little") + (12 + len(body)).to_bytes(4, "little") + body


@pytest.fixture
def collections(tmp_path):
    """The three collections as they answer, with rows that must not get in beside the good ones."""
    sunny, evening = exr(room(4000, 45), tmp_path), exr(room(2000, 5, 1.8), tmp_path)
    header = "id,file_path,preview_path,width,height,format,source,source_url,license,author,sha256,tags,category,lighting\n"

    def row(name, data, licence="CC0-1.0", source="polyhaven", digest=None):
        return (f"{name},data/{source}/{name}/{name}_1k.exr,p.jpg,1024,512,exr,{source},https://example.org/{name},{licence},"
                f"Ada,{digest or hashlib.sha256(data).hexdigest()},outdoor,nature,daylight\n")
    files = {
        "train.csv": (header + row("meadow", sunny) + row("nc_field", sunny, "CC-BY-NC-4.0") + row("changed", sunny, digest="0" * 64)
                      + row("bay", evening) + row("someone", sunny, source="blenderkit")).encode(),
        "validation.csv": header.encode(), "test.csv": header.encode(),
        "meadow_1k.exr": sunny, "nc_field_1k.exr": sunny, "changed_1k.exr": sunny, "bay_1k.exr": evening, "someone_1k.exr": sunny,
        "Wood01_1K-JPG.zip": surface_zip(), "violin.glb": ball(), "packed.glb": ball(["KHR_draco_mesh_compression"]), "bust.glb": ball(),
        "metadata.jsonl": "\n".join(json.dumps(entry) for entry in (
            {"title": "Violin, Amati, about 1600", "license": "CC0-1.0", "authors": ["Smithsonian"], "triangles": 1500,
             "tiers": {"engine": {"path": "engine/a/violin.glb", "bytes": 1}}},
            {"title": "Banjo", "license": "CC0-1.0", "triangles": 1500, "tiers": {"engine": {"path": "engine/a/packed.glb"}}},
            {"title": "Bust of a man with a violin", "license": "CC0-1.0", "tiers": {"engine": {"path": "engine/a/bust.glb"}}},
            {"title": "Guitar", "license": "unknown", "tiers": {"engine": {"path": "engine/a/violin2.glb"}}})).encode(),
    }
    asked = []

    def get(url, *, most, seconds=90):
        asked.append(url)
        if "full_json" in url:
            wood = "q=wood" in url
            return json.dumps({"foundAssets": [{"assetId": "Wood01", "displayName": "Wood 01", "displayCategory": "Wood", "dimensionX": 80,
                "downloadFolders": {"default": {"downloadFiletypeCategories": {"zip": {"downloads": [
                    {"attribute": "2K-JPG", "fullDownloadPath": "https://ambientcg.com/get?file=Wood01_2K-JPG.zip"},
                    {"attribute": "1K-JPG", "fullDownloadPath": "https://ambientcg.com/get?file=Wood01_1K-JPG.zip"}]}}}}}] if wood else []}).encode()
        name = url.rsplit("/", 1)[-1].rsplit("=", 1)[-1]
        if name not in files:
            raise OSError("HTTP 404")
        assert len(files[name]) <= most
        return files[name]
    get.asked = asked
    return get


def test_only_what_is_given_to_everyone_is_free():
    assert all(free(x) for x in ("CC0-1.0", "cc0", "CC0 1.0", "Public Domain", "https://creativecommons.org/publicdomain/zero/1.0/"))
    assert not any(free(x) for x in ("", None, "unknown", "cc-by-4.0", "CC-BY-NC-4.0", "cc0 except faces", "other", "mit"))


def test_the_stock_takes_the_good_rows_and_leaves_the_others(collections, tmp_path, monkeypatch):
    monkeypatch.setenv(supply.FOLDER, str(tmp_path / "stock"))
    result = supply.fill(get=collections)
    assert result["stock"] == {"light": 2, "surface": 1, "object": 1} and result["error"] is None
    stock = {item["title"]: item for item in supply.items()}
    assert set(stock) == {"meadow", "bay", "Wood 01", "Violin, Amati, about 1600"}
    assert stock["meadow"]["suits"] == ["sun"] and stock["bay"]["suits"] == ["sunset"]
    assert stock["Wood 01"]["suits"] == ["walnut"] and stock["Wood 01"]["centimetres"] == 80 and stock["Wood 01"]["rough"] == 0.4
    assert stock["Violin, Amati, about 1600"]["names"] == ["violin"]
    # The licence and the maker are known before anything is fetched: refused rows are never downloaded.
    assert not [url for url in collections.asked if "nc_field" in url or "someone" in url or "bust" in url]
    assert "Ada" in (tmp_path / "stock" / "CREDITS.txt").read_text()
    assert not list((tmp_path / "stock").rglob("*.part"))
    # A second look finds the stock and does not fetch it again.
    before = len(collections.asked)
    assert supply.fill(get=collections)["added"] == 0
    assert not [url for url in collections.asked[before:] if url.endswith(("meadow_1k.exr", "bay_1k.exr", "Wood01_1K-JPG.zip", "violin.glb"))]


def test_a_dead_collection_or_a_web_page_never_stops_the_others(collections, tmp_path, monkeypatch):
    monkeypatch.setenv(supply.FOLDER, str(tmp_path / "stock"))

    def get(url, **limits):
        if "ambientcg" in url:
            raise OSError("no answer")
        if "smithsonian" in url:
            return b"<!DOCTYPE html><title>Sign in</title>"
        return collections(url, **limits)
    result = supply.fill(get=get)
    assert result["stock"]["light"] == 2 and result["stock"]["surface"] == result["stock"]["object"] == 0


def test_brightness_survives_the_way_into_the_camera(tmp_path):
    pixels = room(900, 45)
    raw = exr(pixels, tmp_path)
    supply.write_light(supply.read_light(raw), tmp_path / "a.hdr")
    again = supply.read_light((tmp_path / "a.hdr").read_bytes())
    assert np.allclose(again.max(), pixels.max(), rtol=0.02)
    assert np.allclose(again[400, 10], pixels[400, 10], rtol=0.02)


def test_damaged_and_packed_models_are_refused():
    for bad in (b"", b"glTF" + b"\0" * 40, ball()[:900], ball(["KHR_draco_mesh_compression"]), ball(["EXT_meshopt_compression"])):
        with pytest.raises((Refused, ValueError)):
            supply.read_model(bad)
    parts = supply.read_model(ball())
    assert parts[0]["image"].shape == (32, 32, 3) and np.allclose(parts[0]["P"].min(axis=0), [3, 1, 3], atol=1e-5)


def test_people_and_weapons_are_no_props():
    assert supply.object_names("Violin made by Stradivari") == ["violin"]
    for title in ("Life mask of a pianist", "Marble bust, piano maker", "Drum with skull", "Toy pistol and bell", "Statue holding a harp"):
        assert supply.object_names(title) == []


@pytest.mark.skipif(not engines.node_binary(), reason="Node.js runs the camera")
def test_the_camera_uses_the_stock_and_names_its_makers(collections, tmp_path, monkeypatch):
    monkeypatch.setenv(supply.FOLDER, str(tmp_path / "stock"))
    supply.fill(get=collections)
    engine = Engine(size=2)
    try:
        ask = {"width": 96, "height": 96, "look": "auto", "budget": 1, "out": str(tmp_path / "p"), "timeout": 120}
        made = engine.ask("picture", studio.SHIPPED, idea="an old violin on a wooden table", seed=3, **ask)
        assert made["look"] == "photo" and made["scene"] == "found"
        assert any("Violin, Amati" in line and "CC0" in line for line in made["from"])
        assert (tmp_path / "p").stat().st_size == 96 * 96 * 3
        seen = set()
        for seed in range(14):
            for line in engine.ask("picture", studio.SHIPPED, idea="a vinyl record", seed=seed, **ask).get("from") or []:
                seen.add(line.split(" by ")[0])
        assert "Wood 01" in seen
    finally:
        engine.close()
