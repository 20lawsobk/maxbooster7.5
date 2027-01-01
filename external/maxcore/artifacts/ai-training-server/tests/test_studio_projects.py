"""Versions with branches, comments at a frame and review links around a film's timeline."""
import pytest

from ai_model.studio.projects import ProjectError, Projects, changes


def timeline(**over):
    base = {"version": 1, "seconds": 10.0, "fps": 24, "width": 1080, "height": 1920,
            "video": [{"id": "v1", "start": 0, "end": 4, "what": "vinyl", "source": {"object": "vinyl"}, "move": "push", "turn": "cut"},
                      {"id": "v2", "start": 4, "end": 10, "what": "city", "source": {"painted": "city"}, "move": "left", "turn": "melt"}],
            "voice": [{"id": "s1", "text": "Out now."}], "signs": [], "titles": [], "effects": [], "card": {"title": "X"}, "ask": {"look": None}}
    return {**base, **over}


def test_versions_know_where_they_came_from_and_branches_part_ways(tmp_path):
    store = Projects(tmp_path)
    project = store.create("ann", timeline(), name="Midnight Sleeve", film="/uploads/videos/a.mp4")
    assert project["branches"] == {"main": "v1"} and project["versions"][0]["shots"] == 2
    later = timeline(seconds=12.0, voice=[{"id": "s1", "text": "Out Friday."}])
    second = store.commit(project["id"], "ann", later, note="the date")
    assert second["id"] == "v2" and second["parent"] == "v1" and 'line 1: "Out now." -> "Out Friday."' in second["changed"]
    assert store.branch(project["id"], "ann", "noir", at="v1") == {"branch": "noir", "at": "v1"}
    other = timeline(ask={"look": "noir"})
    third = store.commit(project["id"], "ann", other, branch="noir", note="black and white")
    assert third["parent"] == "v1" and "look: None -> noir" in third["changed"]
    assert [v["id"] for v in store.history(project["id"], "ann", "noir")] == ["v3", "v1"]
    assert [v["id"] for v in store.history(project["id"], "ann")] == ["v2", "v1"]
    assert store.timeline(project["id"], "ann", branch="noir")["ask"]["look"] == "noir"
    assert "length: 12.0 s -> 10.0 s" in store.compare(project["id"], "ann", "v2", "v3")
    with pytest.raises(ProjectError) as wrong:
        store.get(project["id"], "bob")
    assert wrong.value.status == 403
    with pytest.raises(ProjectError):
        store.branch(project["id"], "ann", "noir")


def test_what_changed_is_said_piece_by_piece():
    after = timeline(video=[{"id": "v1", "start": 0, "end": 5, "what": "cassette", "source": {"object": "cassette"}, "move": "orbit", "turn": "cut"},
                            {"id": "v3", "start": 5, "end": 10, "what": "ocean", "source": {"painted": "ocean"}, "move": "left", "turn": "melt"}],
                     titles=[{"id": "t1", "text": "NEW"}])
    told = changes(timeline(), after)
    assert any(line.startswith("shot v1: shows cassette instead of vinyl") and "the camera moves orbit" in line for line in told)
    assert "shot v2 is gone" in told and any(line.startswith("shot v3 is new") for line in told) and "titles: 0 -> 1" in told
    assert changes(timeline(), timeline()) == []


def test_comments_sit_on_frames_and_a_review_link_lets_a_guest_comment_and_nothing_else(tmp_path):
    store = Projects(tmp_path)
    project = store.create("ann", timeline(), name='A "film" <b>')
    note = store.comment(project["id"], "ann", "v1", 3.021, "The cut is late here.")
    assert note["frame"] == 73 and note["at"] == pytest.approx(73 / 24, abs=0.001) and note["guest"] is False
    assert store.comment(project["id"], "ann", "v1", 99, "end")["frame"] == 240
    link = store.share(project["id"], "ann")
    shown = store.review(link["token"])
    assert shown["version"]["id"] == "v1" and len(shown["comments"]) == 2
    guest = store.review_comment(link["token"], 1.0, "<script>alert(1)</script> love it", by="Dre")
    assert guest["guest"] is True and guest["frame"] == 24
    page = store.review_page(link["token"], "/uploads/videos/a.mp4", "/api/video/review/x/comments")
    assert "<script>alert(1)</script>" not in page and "&lt;script&gt;alert(1)&lt;/script&gt; love it" in page and "A &quot;film&quot; &lt;b&gt;" in page
    assert store.settle(project["id"], "ann", guest["id"])["done"] is True
    with pytest.raises(ProjectError):
        store.share(project["id"], "bob")
    with pytest.raises(ProjectError):
        store.review("not-a-token")
    assert store.unshare(project["id"], "ann", link["token"]) is True
    with pytest.raises(ProjectError):
        store.review(link["token"])
    with pytest.raises(ProjectError):
        store.comment(project["id"], "ann", "v9", 1, "x")


def test_a_feed_says_what_happened_in_order_and_a_wait_ends_when_something_does(tmp_path):
    import json
    import threading
    import time

    store = Projects(tmp_path)
    pid = store.create("ann", timeline(), name="X", film="/uploads/videos/a.mp4", members=["ben"])["id"]
    assert [event["kind"] for event in store.feed(pid, "ann")["events"]] == ["version"]
    store.commit(pid, "ben", timeline(seconds=12.0), note="longer", film="/uploads/videos/b.mp4")
    comment = store.comment(pid, "ann", "v2", 1.0, "too long")
    store.settle(pid, "ben", comment["id"])
    store.branch(pid, "ann", "noir")
    store.share(pid, "ann")
    feed = store.feed(pid, "ben")
    assert [event["kind"] for event in feed["events"]] == ["version", "version", "comment", "settled", "branch", "shared"]
    assert [event["n"] for event in feed["events"]] == [1, 2, 3, 4, 5, 6] and feed["last"] == 6
    second = feed["events"][1]
    assert second["by"] == "ben" and second["version"] == "v2" and second["film"] == "/uploads/videos/b.mp4" and second["changed"] >= 1
    assert feed["events"][2]["text"] == "too long" and feed["events"][2]["frame"] == 24
    assert [event["kind"] for event in store.feed(pid, "ann", after=4)["events"]] == ["branch", "shared"]
    # a wait with nothing new ends on time with nothing; one in which something happens ends then
    began = time.time()
    assert store.wait(pid, "ann", after=6, seconds=0.6)["events"] == [] and 0.5 <= time.time() - began < 3
    threading.Timer(0.3, lambda: store.comment(pid, "ben", "v2", 2.0, "better")).start()
    began = time.time()
    got = store.wait(pid, "ann", after=6, seconds=10)
    assert got["events"][0]["text"] == "better" and got["last"] == 7 and time.time() - began < 4
    with pytest.raises(ProjectError) as stranger:
        store.feed(pid, "eve")
    assert stranger.value.status == 403
    # a project from before there was a feed gets one from what it holds
    path = tmp_path / f"{pid}.json"
    old = json.loads(path.read_text())
    del old["events"]
    path.write_text(json.dumps(old))
    again = store.feed(pid, "ann")
    assert [event["kind"] for event in again["events"]] == ["version", "version", "comment", "comment"] and again["last"] == 4
    store.comment(pid, "ann", "v1", 0.0, "and on")
    assert store.feed(pid, "ann", after=4)["events"][0]["n"] == 5


def test_who_is_here_is_known_for_twenty_seconds_and_a_guest_is_seen_but_told_nothing(tmp_path):
    store, now = Projects(tmp_path), 1000.0
    pid = store.create("ann", timeline(), members=["ben"])["id"]
    store.commit(pid, "ann", timeline(seconds=12.0))
    assert store.here(pid, "ann", name="Ann", version="v2", at=3.25, now=now) == [
        {"who": "ann", "name": "Ann", "version": "v2", "at": 3.25, "since": 1000, "guest": False, "you": True}]
    both = store.here(pid, "ben", version="v1", at=0, now=now + 5)
    assert [(one["who"], one["you"], one["version"], one["at"]) for one in both] == [("ann", False, "v2", 3.25), ("ben", True, "v1", 0.0)]
    # said again, somebody stays, with where they are now; not said again, they are gone after twenty seconds
    again = store.here(pid, "ann", name="Ann", version="v2", at=7.5, now=now + 15)
    assert again[0]["at"] == 7.5 and again[0]["since"] == 1000
    assert [one["who"] for one in store.present(pid, "ann", now=now + 26)] == ["ann"]
    assert store.present(pid, "ann", now=now + 40) == []
    # a version that is not there is not passed on, a second that is no number neither; a stranger is refused
    odd = store.here(pid, "ann", version="v9", at="soon", now=now + 50)
    assert odd[0]["version"] is None and odd[0]["at"] is None
    with pytest.raises(ProjectError):
        store.here(pid, "eve", now=now)
    # a guest on a review link is seen by the people of the project, and is told nothing
    token = store.share(pid, "ann")["token"]
    assert store.review_here(token, "g7x2k9abcd", name="Dre", at=1.5, now=now + 60) is None
    seen = store.present(pid, "ann", now=now + 61)
    assert [(one["who"], one["name"], one["guest"], one["at"]) for one in seen] == [("ann", "ann", False, None), ("guest:g7x2k9abcd", "Dre", True, 1.5)]
    with pytest.raises(ProjectError):
        store.review_here(token, "<script>", now=now)
    with pytest.raises(ProjectError):
        store.review_here("nothing", "g7x2k9abcd", now=now)
    # leaving takes somebody off the list at once
    store.here(pid, "ann")
    store.here(pid, "ben")
    store.left(pid, "ann")
    assert [one["who"] for one in store.present(pid, "ben")] == ["ben"]


def test_a_page_link_shows_a_project_to_one_of_its_people_who_can_comment_and_cannot_change_it(tmp_path):
    store = Projects(tmp_path)
    pid = store.create("ann", timeline(), name="Midnight <Sleeve>", film="/uploads/videos/a.mp4", members=["ben"])["id"]
    token = store.page_link(pid, "ben")["token"]
    shown = store.page(token)
    assert shown["you"] == "ben" and shown["newest"] == "v1" and shown["last"] == 1 and shown["fps"] == 24 and shown["versions"][0]["film"] == "/uploads/videos/a.mp4"
    comment = store.page_comment(token, "v1", 1.0, "nice </script><img src=x onerror=alert(1)>")
    assert comment["by"] == "ben" and comment["guest"] is False and comment["frame"] == 24
    assert store.page_feed(token, after=1)["events"][0]["comment"] == comment["id"]
    assert store.page_settle(token, comment["id"])["done"] is True
    assert [event["kind"] for event in store.page_feed(token)["events"]] == ["version", "comment", "settled"]
    assert store.page_here(token, version="v1", at=2.0)[0]["you"] is True
    store.page_left(token)
    assert store.present(pid, "ann") == []
    page = store.project_page(token, "/api/video/page/" + token)
    assert "Midnight &lt;Sleeve&gt;" in page and "<Sleeve>" not in page
    assert page.count("</script>") == 1 and "<img src=x" not in page and "\\u003c/script\\u003e" in page
    assert 'BASE="/api/video/page/' + token + '"' in page and "/feed?after=" in page and "'/here'" in page and "sendBeacon" in page
    # the review page says that a guest is watching only when it is given where to say it
    link = store.share(pid, "ann")["token"]
    assert "setInterval(beat,4000)" in store.review_page(link, "/uploads/videos/a.mp4", "/c", "/h") and 'HERE=""' in store.review_page(link, "/uploads/videos/a.mp4", "/c")
    # only the people of a project get a link; a link that was withdrawn is dead; so is that of somebody no longer a member
    with pytest.raises(ProjectError) as stranger:
        store.page_link(pid, "eve")
    assert stranger.value.status == 403
    with pytest.raises(ProjectError):
        store.page("nothing")
    assert store.page_unlink(pid, "ann", token) is True
    with pytest.raises(ProjectError):
        store.page(token)
    with pytest.raises(ProjectError):
        store.page_comment(token, "v1", 0.0, "still here?")


def test_a_link_serves_the_films_itself_because_the_stored_address_answers_only_the_owner(tmp_path):
    store = Projects(tmp_path)
    pid = store.create("ann", timeline(), name="Low Tide", film="/uploads/videos/a.mp4", members=["ben"])["id"]
    token = store.page_link(pid, "ben")["token"]
    films = f"/api/video/page/{token}/film"
    # the page, its data and its feed name each film where the link serves it; what is kept stays as it was
    assert store.page(token, films)["versions"][0]["film"] == films + "/v1"
    assert store.page(token)["versions"][0]["film"] == "/uploads/videos/a.mp4"
    assert store.get(pid, "ann")["versions"][0]["film"] == "/uploads/videos/a.mp4"
    page = store.project_page(token, f"/api/video/page/{token}", films)
    assert films + "/v1" in page and "/uploads/videos/a.mp4" not in page
    store.commit(pid, "ann", timeline(seconds=12.0), note="longer", film="/uploads/videos/b.mp4")
    new = [event for event in store.page_feed(token, 1, films)["events"] if event["kind"] == "version"]
    assert new[0]["film"] == films + "/v2" and store.page_feed(token, 1)["events"][0]["film"] == "/uploads/videos/b.mp4"
    # a version without a film has none by link either
    bare = store.create("ann", timeline(), name="Bare")["id"]
    assert store.page(store.page_link(bare, "ann")["token"], "/x")["versions"][0]["film"] is None
    # the link says which stored film it may show, and nothing for a version or a link that is not there
    assert store.page_film(token, "v2") == ("/uploads/videos/b.mp4", ["ann"]) and store.page_film(token, "v1")[0] == "/uploads/videos/a.mp4"
    # and whose film it has to be: whoever kept the version while they are on the project, otherwise the owner
    store.commit(pid, "ben", timeline(seconds=13.0), note="ben's cut", film="/uploads/videos/c.mp4")
    assert store.page_film(token, "v3") == ("/uploads/videos/c.mp4", ["ben"])
    with pytest.raises(ProjectError) as missing:
        store.page_film(token, "v9")
    assert missing.value.status == 404
    with pytest.raises(ProjectError):
        store.page_film("not-a-token", "v1")
    share = store.share(pid, "ann", "v1")["token"]
    assert store.review_film(share) == ("/uploads/videos/a.mp4", ["ann"])
    with pytest.raises(ProjectError):
        store.review_film(token)  # a page link is no review link
