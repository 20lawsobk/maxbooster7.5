"""The page of a project in a real browser: two of its people have it open, and each sees what the other does as it happens."""
import json
import shutil
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

from ai_model.studio.projects import ProjectError, Projects

CHROME = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not CHROME or not NODE, reason="a browser and Node.js open the page")


def timeline(**over):
    base = {"version": 1, "seconds": 10.0, "fps": 24, "width": 1080, "height": 1920,
            "video": [{"id": "v1", "start": 0, "end": 10, "what": "vinyl", "source": {"object": "vinyl"}, "move": "push", "turn": "cut"}],
            "voice": [{"id": "s1", "text": "Out now."}], "signs": [], "titles": [], "effects": [], "card": {"title": "X"}, "ask": {"look": None}}
    return {**base, **over}


def serve(store, pid):
    """The routes the page calls, as MaxCore has them under /api/video/page/{token}, answered from the same store."""

    class Routes(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def answer(self, body, kind="application/json", status=200):
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def handle_one(self, method):
            url = urlparse(self.path)
            parts = url.path.strip("/").split("/")
            length = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}") if length else {}
            try:
                if method == "POST" and url.path == "/test/commit":
                    return self.answer(store.commit(pid, "ann", timeline(seconds=12.0), note="longer", film="/uploads/videos/b.mp4"))
                if parts[:3] != ["api", "video", "page"] or len(parts) < 4:
                    return self.answer({"detail": "not here"}, status=404)
                token, what = parts[3], parts[4] if len(parts) > 4 else ""
                if method == "GET" and not what:
                    return self.answer(store.project_page(token, f"/api/video/page/{token}"), "text/html; charset=utf-8")
                if method == "GET" and what == "feed":
                    asked = parse_qs(url.query)
                    after, until = int(asked.get("after", ["0"])[0]), time.time() + min(30.0, float(asked.get("wait", ["0"])[0]))
                    while True:
                        found = store.page_feed(token, after)
                        if found["events"] or time.time() >= until:
                            return self.answer(found)
                        time.sleep(0.2)
                if method == "POST" and what == "here":
                    return self.answer(store.page_here(token, name=body.get("name") or "", version=body.get("version"), at=body.get("at")))
                if method == "POST" and what == "left":
                    store.page_left(token)
                    return self.answer({})
                if method == "POST" and what == "comments":
                    if body.get("comment"):
                        return self.answer(store.page_settle(token, body["comment"], body.get("done") is not False))
                    return self.answer(store.page_comment(token, body.get("version") or "", body.get("at") or 0, body.get("text") or ""))
                return self.answer({"detail": "not here"}, status=404)
            except ProjectError as exc:
                return self.answer({"detail": str(exc)}, status=exc.status)
            except (BrokenPipeError, ConnectionResetError):
                return None

        def do_GET(self):
            self.handle_one("GET")

        def do_POST(self):
            self.handle_one("POST")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Routes)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def test_two_people_on_the_page_of_a_project_see_each_other_and_what_each_does(tmp_path):
    store = Projects(tmp_path / "projects")
    pid = store.create("ann", timeline(), name="Midnight Sleeve", film="/uploads/videos/a.mp4", members=["ben"])["id"]
    ann, ben = store.page_link(pid, "ann")["token"], store.page_link(pid, "ben")["token"]
    server = serve(store, pid)
    at = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        ran = subprocess.run([NODE, str(Path(__file__).parent / "helpers" / "page_driver.mjs"), CHROME, f"{at}/api/video/page/{ann}",
                              f"{at}/api/video/page/{ben}", f"{at}/test/commit"], capture_output=True, text=True, timeout=150)
    finally:
        server.shutdown()
    seen = json.loads(ran.stdout.strip().splitlines()[-1]) if ran.stdout.strip() else {"error": ran.stderr[-400:]}
    assert not seen.get("error"), seen
    assert seen["presence"] is True, "each is on the other's list of who is here"
    assert 0 <= seen["comment"] < 6000 and "ben commented on v1" in seen["log"], f"a comment appears on the other page as it is written: {seen}"
    assert 0 <= seen["version"] < 6000, f"a new version appears on the page: {seen}"
    assert 0 <= seen["settled"] < 6000, f"a comment settled by one is settled for the other: {seen}"
    assert 0 <= seen["left"] < 26000, f"somebody who closes the page is off the list: {seen}"
    assert seen["reloads"] == 1, "and the page was loaded once"
    # what the page did is in the project
    project = store.get(pid, "ann")
    assert [c["text"] for c in project["comments"]] == ["Too loud at the start"] and project["comments"][0]["by"] == "ben" and project["comments"][0]["done"] is True
    assert [v["id"] for v in project["versions"]] == ["v1", "v2"]
