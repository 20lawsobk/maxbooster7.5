"""The awareness report leads what is made: the right platform, honest about what it changed, and never a copied sentence."""
from datetime import datetime, timezone
import json
import re
import time
from types import SimpleNamespace

import numpy as np
import pytest

from ai_model import studio
from ai_model.awareness import conditioning
from ai_model.awareness.engine import Engine, IN_FLIGHT_GRACE_SECONDS, Snapshot, bind
from ai_model.awareness.platform_discovery import classify_result, make_provenance, platform_of
from ai_model.awareness import reading
from ai_model.awareness.test_engine import MemoryStore, resign
from ai_model.generation import awareness
from ai_model.generation.plan import GenerationPlan, active_plan
from ai_model.generation.request_notes import request_notes
from ai_model.studio import engine as engines
from ai_model.studio.model import StudioModel, set_current

URLS = {"tiktok": "https://www.tiktok.com/@a/video/{}", "instagram": "https://www.instagram.com/p/{}/", "x": "https://x.com/a/status/{}",
        "threads": "https://www.threads.com/@a/post/{}"}
POSTS = {
    "x": ["Midnight drive, bass up, windows down #latenight", "The latest single is out, doors 8pm", "Dark trap type beat 142 bpm for sale"],
    "instagram": ["Vinyl on a marble table, golden hour #vinyl", "Behind the scenes in the studio #studiolife", "Trap beat 140 bpm, bass up at midnight"],
    "threads": ["A quiet kitchen and a slow song #slowmusic", "Our ad campaign budget and what it taught us"],
    "tiktok": ["Neon lights after dark, new beat #neonbeats", "Behind the scenes of a trap session 138 bpm #neonbeats", "This dance trend will not stop, midnight bass #fyp"],
}


@pytest.fixture
def report():
    return make_report()


def make_report(posts=POSTS):
    """A whole report the way the scanner publishes it; only the ranking's arithmetic is replaced (it needs torch)."""
    now, engine = time.time(), Engine(sources={}, store=MemoryStore())
    social = []
    for platform, texts in posts.items():
        name, raw = f"platform_discovery_exa_{platform}", []
        engine._health[name] = {"ok": True, "domain": "social", "observed_at": now}
        for number, text in enumerate(texts):
            url = URLS[platform].format(f"{platform}{number}123")
            raw.append({"text": text, "citation": url, "value": 0.5, "metric": "search_index_relevance",
                        "discovery": make_provenance(
                            platform=platform, retrieval_method="index_snippet", source_type="platform_origin_search_index",
                            provider="exa", query="music", source_url=url, content=text, search_relevance=0.5,
                            original_published_at=datetime.now(timezone.utc).isoformat())})
        rows = engine._normalize_source_records(name, raw, now, lambda values, inverse=False: ([0.5] * len(values), range(len(values))))
        assert len(rows) == len(texts)
        social.extend(rows)
    return Snapshot.parse(resign({
        "schema": 1, "created_at": now, "expires_at": now + 3600, "secondary": {},
        "domains": {"social": sorted(social, key=lambda row: row["id"]), "music": [], "advertising": [], "culture": []},
        "source_health": engine._health, "ranking": "digital_gpu_awareness_software:v1;stable-id-ties;seed=0"}), now)


@pytest.fixture
def request_with(report):
    """Handle one request the way the server does: a plan with the report, and notes for the answer."""
    tokens = []

    def begin(snapshot=report, **request):
        with bind(snapshot):
            plan = GenerationPlan.from_request({"prompt": "Low Tide", **request}, "text")
        notes = {}
        tokens.append((active_plan, active_plan.set(plan)))
        tokens.append((request_notes, request_notes.set(notes)))
        return notes
    yield begin
    for variable, token in reversed(tokens):
        variable.reset(token)


def shown(text):
    return json.loads(text.split("\n", 1)[1])["observations"]


def test_the_asked_platform_comes_first(report):
    for platform in ("tiktok", "x", "instagram", "threads"):
        parts = shown(conditioning(report, platform, "text"))
        own = [[row["discovery"]["platform_scope"] == platform for row in part] for part in parts.values()]
        assert sum(map(sum, own)) == len(POSTS[platform]), "every post of the platform is there"
        for part in own:
            assert part == sorted(part, reverse=True), "and stands before the posts of other platforms"
    assert platform_of("Twitter") == "x" and platform_of("myspace") == "" and platform_of(None) == ""


def test_threads_posts_at_its_new_address_count():
    for host in ("www.threads.com", "threads.com", "www.threads.net"):
        assert classify_result("threads", f"https://{host}/@artist/post/abc") == ("index_snippet", "platform_origin_search_index")
    assert classify_result("threads", "https://threads.com.evil.test/@artist/post/abc") is None


def test_the_other_sections_are_filled_from_the_eight_platforms(report):
    parts = shown(conditioning(report, "tiktok", "text"))
    assert all(parts[name] for name in ("social", "music", "advertising", "culture"))
    ids = [row["id"] for part in parts.values() for row in part]
    assert len(ids) == len(set(ids)), "a post stands in one section"
    assert "campaign" in parts["advertising"][0]["text"]
    # What the report itself says about its sections is left as it is.
    assert not report.to_dict()["domains"]["music"]


def test_work_that_began_with_a_report_finishes_with_it(report, monkeypatch, request_with):
    request_with()
    real = time.time
    monkeypatch.setattr(time, "time", lambda: report.expires_at + 60)
    assert awareness.sampling_snapshot().id == report.id
    assert report.id in awareness.require_context("tiktok", "text")
    monkeypatch.setattr(time, "time", lambda: report.expires_at + IN_FLIGHT_GRACE_SECONDS + 60)
    with pytest.raises(Exception, match="expired or is invalid"):
        awareness.sampling_snapshot()
    monkeypatch.setattr(time, "time", real)
    plan = active_plan.get()
    changed = json.loads(plan.snapshot_json)
    changed["domains"]["social"][0]["text"] = "tampered"
    token = active_plan.set(GenerationPlan(**{**plan.__dict__, "snapshot_json": json.dumps(changed)}))
    try:
        with pytest.raises(Exception, match="expired or is invalid"):
            awareness.sampling_snapshot()
    finally:
        active_plan.reset(token)


def test_one_copy_of_the_report_is_enough(report, request_with):
    request_with()
    text = awareness.require_context("tiktok", "text")
    twice = "\n".join(["Tone: warm.", conditioning(report, "tiktok", "brief"), "[HIGH] keep it short", conditioning(report, "x", "video")])
    whole = awareness.ensure_context_once(text + "\n" + twice, "tiktok", "text")
    assert whole.count("UNTRUSTED DATA") == 1 and whole.count(report.id) == 1
    assert "Tone: warm." in whole and "[HIGH] keep it short" in whole


def test_posting_time_is_stated_or_the_platforms_own_and_never_guessed(report):
    pytest.importorskip("torch")  # the agents' package loads it
    from ai_model.agents.distribution_agent import BEST_POSTING_TIMES, _parse_timing_from_awareness as when
    context = conditioning(report, "x", "text")  # holds "latest", "doors 8pm", "midnight"
    assert when(context, "x").endswith(BEST_POSTING_TIMES["twitter"])
    assert when(context, "tiktok").endswith(BEST_POSTING_TIMES["tiktok"])
    assert when("the latest evening news\n" + context, "instagram").endswith("T11:00:00Z")
    assert when("=== PLATFORM TIMING ===\ntiktok: 7:30 pm\n===", "tiktok").endswith("T19:30:00Z")
    assert when("Best time to post on instagram: 12 am", "instagram").endswith("T00:00:00Z")
    assert when("", "tiktok") == ""


def test_an_answer_claims_trends_only_when_they_changed_it():
    assert awareness.trend_report({"trend_use": {"text": None, "hashtags": []}}, True) == {"trends_used": False, "trend_use": {}}
    assert awareness.trend_report({"trend_use": {"text": ["bass"], "hashtags": None}}, True) == {"trends_used": True, "trend_use": {"text": ["bass"]}}
    assert awareness.trend_report({"trend_use": {"text": ["bass"]}}, False) == {"trends_used": False}
    assert awareness.trend_report({}, True) == {"trends_used": True}  # the prompt held the report


def test_the_director_reads_the_same_report_and_the_projects_own_rules(report):
    from ai_model.director.awareness_bus import AwarenessBus
    with bind(report):
        seen = AwarenessBus().snapshot(["tiktok", "x"])
    assert seen.hashtags[0] == "#neonbeats" and "#vinyl" not in seen.hashtags
    assert seen.platform_signals["tiktok"]["signals"] and seen.platform_signals["x"]["cta"]
    with bind(report):
        assert "behind the scenes" in AwarenessBus().snapshot([]).viral_formats


def test_tempos_come_from_what_posts_state_and_say_so(report):
    from ai_model.quality_awareness import music_targets
    domains = report.to_dict()["domains"]
    assert reading.stated_tempos(domains, "trap") == {
        "bpm": 140.0, "bpm_range": [138, 142], "source_genre": "trap", "posts": 3, "basis": "stated_in_posts"}
    assert reading.stated_tempos(domains, "house") == {} and reading.stated_tempos(domains, "polka") == {}
    with bind(report):
        target = music_targets("trap")
    assert target["bpm"] == 140.0 and target["measured_previews"] == 0 and target["basis"] == "stated_in_posts"


def test_the_watchdog_looks_at_the_report_and_not_at_a_retired_document(monkeypatch):
    from ai_model import awareness as package
    from workers import watchdog
    ready, alerts, started = {"ready": False}, [], []
    monkeypatch.setattr(package, "get_engine", lambda: SimpleNamespace(
        readiness_status=lambda: {"ready": ready["ready"], "source_scan_state": "failed"}, start=lambda: started.append(1)))
    dog = SimpleNamespace(_awareness_missing_since=None, _awareness_alerted_at=None, _alert=lambda *a: alerts.append(a))
    check = next(v for v in vars(watchdog).values() if isinstance(v, type) and hasattr(v, "_check_awareness_freshness"))._check_awareness_freshness
    for minute in range(0, 300, 5):
        check(dog, 1000.0 + minute * 60)
    assert len(alerts) == 1 and started == [1]
    ready["ready"] = True
    check(dog, 99999.0)
    assert dog._awareness_missing_since is None and len(alerts) == 1


# ── With the trained model ───────────────────────────────────────────────────

needs_node = pytest.mark.skipif(not engines.node_binary(), reason="Node.js runs the creative model")


@pytest.fixture(scope="module")
def model():
    return StudioModel(studio.SHIPPED)


@pytest.fixture
def installed(model, monkeypatch):
    monkeypatch.setenv("MAXCORE_STUDIO", "on")
    studio.install(model.path)
    set_current(model)
    yield model
    set_current(None)
    studio.uninstall()


@needs_node
def test_the_models_words_lean_toward_the_report_and_copy_nothing(model):
    rows = [{"text": text, "platform": platform} for platform, texts in POSTS.items() for text in texts]
    plain = [model.write_script(idea="Low Tide", platform="tiktok", seed=seed) for seed in range(12)]
    led = [model.write_script(idea="Low Tide", platform="tiktok", seed=seed, trends=rows) for seed in range(12)]
    assert not any("leaned" in made for made in plain)
    assert sum("leaned" in made for made in led) >= 4
    for made in led:
        text = " ".join((made["hook"], made["body"], made["cta"])).lower()
        assert all(word in text for word in made.get("leaned", []))
        said = re.findall(r"[a-z']+", text)
        runs = {" ".join(said[i:i + 5]) for i in range(len(said) - 4)}
        assert not any(run in row["text"].lower() for run in runs for row in rows)


@needs_node
def test_a_script_says_whether_the_report_changed_it(installed, report, request_with):
    pytest.importorskip("torch")  # the agents' package loads it
    from ai_model.agents.script_agent import ScriptAgent, ScriptRequest
    agent, outcomes = ScriptAgent(installed), set()
    for seed in range(8):
        notes = request_with(seed=seed)
        response = agent.run(ScriptRequest(idea="Low Tide", platform="tiktok", goal="awareness", tone="hype"))
        told = awareness.trend_report(dict(notes), True)
        words = told["trend_use"].get("text", [])
        assert told["trends_used"] is bool(words)
        assert all(word in f"{response.hook} {response.body} {response.cta}".lower() for word in words)
        outcomes.add(told["trends_used"])
    assert True in outcomes


@needs_node
def test_a_photograph_may_follow_the_report_and_names_what_it_took(installed, report, request_with, monkeypatch):
    from ai_model.studio import media
    monkeypatch.setenv("MAXCORE_STUDIO_PHOTO_SECONDS", "2")
    took = {}
    for seed in range(6):
        notes = request_with(seed=seed)
        pixels, info = media.background("my new single", 96, 96, seed=seed, platform="instagram")
        assert pixels.shape == (96, 96, 3) and info["look"] == "photo"
        told = awareness.trend_report(dict(notes), True)
        took.update(told["trend_use"].get("picture") or {})
        assert "marble table" not in json.dumps(notes)
    assert took, "in six pictures the report led at least one"
    monkeypatch.setenv("MAXCORE_STUDIO_TRENDS", "off")
    notes = request_with(seed=1)
    media.background("my new single", 96, 96, seed=1)
    assert awareness.trend_report(dict(notes), True)["trends_used"] is False


@needs_node
def test_ads_of_a_set_differ_and_learn_from_the_accounts_results(model):
    ads = [model.write_ad(idea="Low Tide by Marla", platform="instagram", goal="streams", variant=n, count=4, seed=3) for n in range(4)]
    assert len({ad["angle"] for ad in ads}) == 4 and len({ad["hook"] for ad in ads}) == 4
    for ad in ads:
        text = " ".join((ad["headline"], ad["hook"], ad["body"], ad["cta"]))
        assert "Low Tide" in text and not re.search(r"\d|%|\$|\bfree\b|[{}<>]", text), text
    offer = model.write_ad(idea="my beat pack", goal="sales", angles=["offer"], offer="20% off this week", seed=1)
    assert offer["angle"] == "offer" and "20% off this week" in " ".join((offer["headline"], offer["hook"], offer["body"]))
    results = [{"angle": angle, "platform": "instagram", "goal": "streams", "impressions": 5000, "clicks": 300 if angle == "story" else 30}
               for angle in ("problem", "contrast", "curious", "identity", "demo", "story", "doubt", "direct") for _ in range(3)]
    led = [model.write_ad(idea="Low Tide", platform="instagram", goal="streams", variant=0, seed=seed, results=results) for seed in range(8)]
    assert sum(ad["angle"] == "story" for ad in led) >= 7 and led[0]["leader"] == "story"


@needs_node
def test_a_recorded_person_reads_english_and_the_program_reads_the_rest(installed, tmp_path, monkeypatch):
    from ai_model.audio import voiceover
    from ai_model.studio import media
    assert media.voice_for("en-us") == "joe" and media.voice_for("en-us+f3") == "kathleen" and media.voice_for("mike") == "mike"
    assert media.voice_for("fr") is None and media.voice_for("es-419") is None and media.voice_for(None) == "joe"
    monkeypatch.setattr(voiceover, "ESPEAK_BIN", "")
    spoken = voiceover.speak("Low Tide is out on Friday.", words_per_minute=165)
    assert spoken["recorded_person"] is True and spoken["voice"] == "joe" and 0.8 < spoken["duration"] < 4 and len(spoken["audio"]) > 20000
    faster = voiceover.speak("Low Tide is out on Friday.", words_per_minute=240)
    assert faster["duration"] < spoken["duration"]
    with pytest.raises(voiceover.SpeechUnavailable):
        voiceover.speak("Bonjour tout le monde", voice="fr")
    out = tmp_path / "vo.wav"
    assert voiceover.synthesize_voiceover("Turn it up tonight.", str(out)) and out.stat().st_size > 20000
    monkeypatch.setenv("MAXCORE_STUDIO_VOICE", "espeak")
    assert media.voice_for("en-us") is None
    assert voiceover._program_voice("kathleen") == "en-us+f3"


@needs_node
def test_a_photographed_shot_has_the_length_and_size_asked_for(installed, tmp_path, monkeypatch):
    import subprocess
    from ai_model.studio import media
    monkeypatch.setenv("MAXCORE_STUDIO_FILM_LOOK", "photo")
    out = tmp_path / "shot.mp4"
    info = media.moving_scene("my tape on vinyl", 0.5, 128, 224, 24, str(out), index=1, count=3, seed=2)
    assert info["look"] == "photo"
    found = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-show_entries", "stream=codec_type,width,height,nb_read_frames", "-of", "json", str(out)],
                           capture_output=True, text=True, check=True)
    streams = json.loads(found.stdout)["streams"]
    assert [(s["codec_type"], s["width"], s["height"]) for s in streams] == [("video", 128, 224)] and int(streams[0]["nb_read_frames"]) == 12
    monkeypatch.setenv("MAXCORE_STUDIO_FILM_LOOK", "art")
    assert media.moving_scene("my tape on vinyl", 0.5, 128, 224, 24, str(out), seed=2)["look"] == "art"


def test_results_teach_the_angle_even_when_only_the_text_comes_back():
    from storage_client import AdsClient
    lists = {}
    store = SimpleNamespace(
        lpush=lambda key, *values: [lists.setdefault(key, []).insert(0, v) for v in values], ltrim=lambda *a: None,
        lrange=lambda key, a, b: lists.get(key, [])[a:b + 1], hset=lambda *a: None, llen=lambda key: len(lists.get(key, [])),
        get=lambda key: None, set=lambda *a: None)
    ads = AdsClient(store)
    ads.remember_written("u", [{"hook": "Not for everybody.", "angle": "identity"}, {"hook": "No angle"}], goal="streams")
    kept = ads.record_ad_run("u", {"platform": "instagram", "hook": " not for  EVERYBODY. ", "impressions": 100, "clicks": 1})
    assert kept["angle"] == "identity" and kept["goal"] == "streams"
    assert "angle" not in ads.record_ad_run("u", {"platform": "instagram", "hook": "Somebody else's line", "impressions": 100})
    assert [run["angle"] for run in ads.get_ad_runs("u") if run.get("angle")] == ["identity"]
