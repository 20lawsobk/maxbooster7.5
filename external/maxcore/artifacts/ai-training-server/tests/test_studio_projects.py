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
