"""A project's links over HTTP, on the real server: whoever holds one sees the page and its films without a key, and nothing more."""
from types import SimpleNamespace

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from ai_model.generation.private_assets import register_private_asset, remove_private_asset_manifest  # noqa: E402
from ai_model.studio.projects import Projects  # noqa: E402

FILM = bytes(range(256)) * 8


def timeline(**over):
    base = {"version": 1, "seconds": 10.0, "fps": 24, "width": 1080, "height": 1920,
            "video": [{"id": "v1", "start": 0, "end": 10, "what": "vinyl", "source": {"object": "vinyl"}, "move": "push", "turn": "cut"}],
            "voice": [{"id": "s1", "text": "Out now."}], "signs": [], "titles": [], "effects": [], "card": {"title": "X"}, "ask": {"look": None}}
    return {**base, **over}


@pytest.fixture
def links(monkeypatch, tmp_path):
    import server as real

    uploads = tmp_path / "uploads"
    (uploads / "videos").mkdir(parents=True)
    (uploads / "videos" / "ai_000000000001.mp4").write_bytes(FILM)
    (uploads / "videos" / "ai_000000000002.mp4").write_bytes(b"another person's film")
    register_private_asset(uploads, "/uploads/videos/ai_000000000001.mp4", ["ann"])
    register_private_asset(uploads, "/uploads/videos/ai_000000000002.mp4", ["zed"])
    (uploads / "audio-inputs").mkdir()
    (uploads / "audio-inputs" / "private.wav").write_bytes(b"somebody's recording")
    store = Projects(tmp_path / "projects")
    monkeypatch.setattr(real, "_UPLOADS_PATH", uploads)
    monkeypatch.setattr(real, "_projects", lambda: store)
    pid = store.create("ann", timeline(), name="Low Tide", film="/uploads/videos/ai_000000000001.mp4", members=["ben"])["id"]
    return SimpleNamespace(client=TestClient(real.app), store=store, pid=pid, uploads=uploads,
                           review=store.share(pid, "ann")["token"], page=store.page_link(pid, "ben")["token"])


def test_a_review_link_shows_the_film_and_takes_a_comment_without_a_key(links):
    page = links.client.get(f"/api/video/review/{links.review}")
    assert page.status_code == 200 and page.headers["content-type"].startswith("text/html")
    # the page asks the link for its film: the stored address answers the owner alone
    assert f'src="/api/video/review/{links.review}/film"' in page.text and "/uploads/videos/" not in page.text
    whole = links.client.get(f"/api/video/review/{links.review}/film")
    assert whole.status_code == 200 and whole.headers["content-type"] == "video/mp4" and whole.content == FILM
    part = links.client.get(f"/api/video/review/{links.review}/film", headers={"Range": "bytes=100-199"})
    assert part.status_code == 206 and part.content == FILM[100:200] and part.headers["content-range"] == f"bytes 100-199/{len(FILM)}"
    said = links.client.post(f"/api/video/review/{links.review}/comments", json={"at": 1.0, "text": "love the cut", "by": "Dre"})
    assert said.status_code == 200 and said.json()["guest"] is True
    assert links.store.get(links.pid, "ann")["comments"][0]["text"] == "love the cut"
    assert links.client.post(f"/api/video/review/{links.review}/here", json={"guest": "guest-000001", "at": 2.0}).status_code == 200


def test_a_page_link_shows_every_version_with_its_film(links):
    films = f"/api/video/page/{links.page}/film"
    page = links.client.get(f"/api/video/page/{links.page}")
    assert page.status_code == 200 and films + "/v1" in page.text and "/uploads/videos/" not in page.text
    data = links.client.get(f"/api/video/page/{links.page}/data").json()
    assert data["you"] == "ben" and data["versions"][0]["film"] == films + "/v1"
    film = links.client.get(data["versions"][0]["film"], headers={"Range": "bytes=0-9"})
    assert film.status_code == 206 and film.content == FILM[:10]
    # a new version arrives on the feed with a film the link can load
    links.store.commit(links.pid, "ann", timeline(seconds=12.0), note="longer", film="/uploads/videos/ai_000000000001.mp4")
    new = [event for event in links.client.get(f"/api/video/page/{links.page}/feed?after=1").json()["events"] if event["kind"] == "version"]
    assert new[0]["film"] == films + "/v2" and links.client.get(new[0]["film"]).content == FILM


def test_a_link_opens_its_own_film_and_nothing_else(links):
    client = links.client
    # no link, no film; a version that is not there; one link is not the other
    for gone in (f"/api/video/review/{'x' * 32}", f"/api/video/review/{'x' * 32}/film", f"/api/video/page/{'x' * 32}/film/v1",
                 f"/api/video/page/{links.page}/film/v9", f"/api/video/review/{links.page}/film", f"/api/video/page/{links.review}/film/v1"):
        assert client.get(gone).status_code == 404, gone
    # the stored address stays the owner's: without the owner it is not found
    assert client.get("/uploads/videos/ai_000000000001.mp4").status_code == 404
    # only a film in the films' folder is served, whatever a version says its address is
    other = links.store.create("ann", timeline(), name="Other", film="/uploads/audio-inputs/private.wav")["id"]
    assert client.get(f"/api/video/review/{links.store.share(other, 'ann')['token']}/film").status_code == 404
    # nor a film that is not the film of whoever kept the version, even one that is in the films' folder
    theirs = links.store.create("ann", timeline(), name="Theirs", film="/uploads/videos/ai_000000000002.mp4")["id"]
    assert client.get(f"/api/video/review/{links.store.share(theirs, 'ann')['token']}/film").status_code == 404
    # a link is no way to claim to be somebody, and the rest of the studio still needs its owner
    assert client.get(f"/api/video/review/{links.review}", headers={"x-maxcore-user-id": "ann"}).status_code == 403
    assert client.get(f"/api/video/projects/{links.pid}").status_code == 403
    # a film its owner can no longer open is gone for the link too
    remove_private_asset_manifest(links.uploads, "/uploads/videos/ai_000000000001.mp4")
    assert client.get(f"/api/video/review/{links.review}/film").status_code == 404
    register_private_asset(links.uploads, "/uploads/videos/ai_000000000001.mp4", ["ann"])
    assert client.get(f"/api/video/page/{links.page}/film/v1").status_code == 200
    # a withdrawn link shows nothing any more, not the film either
    assert links.store.page_unlink(links.pid, "ann", links.page) is True
    assert client.get(f"/api/video/page/{links.page}/film/v1").status_code == 404
