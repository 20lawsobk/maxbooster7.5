"""Unit tests for MaxCore's first-party Search, Extract, Map, and Crawl engine."""

from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from ai_model.awareness.platform_discovery import (
    FIRST_PARTY_SEARCH_SETTING,
    SEARCH_OPT_IN,
    SEARCH_PROVIDER_SETTING,
    provider_state,
    source_name,
    source_specs,
)
from ai_model.awareness.sources import platform_search
from ai_model.search.engine import MaxCoreSearchEngine
from ai_model.search.extract import (
    ExtractedDocument,
    canonicalize_url,
    chunk_text,
    extract_html,
)
from ai_model.search.providers import _decode_bing_redirect
from ai_model.search.ranking import (
    bm25_scores,
    deduplicate_candidates,
    rank_chunks,
    rank_results,
    synthesize_answer,
)


class MaxCoreSearchEngineTests(unittest.TestCase):
    def test_canonicalize_url_strips_tracking_params_and_normalizes_host(self):
        raw = "HTTPS://www.Example.COM/news/article/?utm_source=x&id=42&fbclid=abc#section"
        self.assertEqual(canonicalize_url(raw), "https://example.com/news/article?id=42")

    def test_decode_bing_redirect_extracts_canonical_publisher_url(self):
        wrapped = (
            "http://www.bing.com/news/apiclick.aspx?ref=FexRss&aid=&tid=abc"
            "&url=https%3A%2F%2Fwww.musicbusinessworldwide.com%2Fstory%2F"
        )
        self.assertEqual(
            _decode_bing_redirect(wrapped),
            "https://www.musicbusinessworldwide.com/story/",
        )

    def test_extract_html_strips_boilerplate_and_extracts_metadata(self):
        sample = """<!doctype html>
        <html>
          <head>
            <title>Independent Music Streaming Trends 2026</title>
            <meta name="description" content="Independent artists grew streaming share." />
            <link rel="canonical" href="https://musicnews.example/trends-2026/" />
            <link rel="icon" href="/assets/favicon.png" />
            <script type="application/ld+json">
              {"@type": "NewsArticle", "datePublished": "2026-12-18T10:00:00Z"}
            </script>
            <style>body { color: red; }</style>
          </head>
          <body>
            <nav>Home | About | Login</nav>
            <article>
              <h1>Streaming Growth</h1>
              <p>Independent artists captured 42% of global streaming revenue in 2026.</p>
              <p>Short-form discovery on YouTube Shorts and TikTok accelerated catalog streams.</p>
              <a href="/reports/2026">Full Report</a>
              <img src="/images/chart.png" />
            </article>
            <footer>Copyright 2026</footer>
            <script>console.log("hidden noise");</script>
          </body>
        </html>"""
        doc = extract_html(sample, "https://musicnews.example/trends-2026?utm_source=rss")
        self.assertEqual(doc.title, "Independent Music Streaming Trends 2026")
        self.assertEqual(doc.published_date, "2026-12-18T10:00:00Z")
        self.assertEqual(doc.canonical_url, "https://musicnews.example/trends-2026")
        self.assertEqual(doc.favicon, "https://musicnews.example/assets/favicon.png")
        self.assertIn("https://musicnews.example/images/chart.png", doc.images)
        self.assertIn("https://musicnews.example/reports/2026", doc.links)
        self.assertIn("# Streaming Growth", doc.markdown)
        self.assertIn("Independent artists captured 42%", doc.text)
        self.assertNotIn("hidden noise", doc.text)
        self.assertNotIn("Copyright 2026", doc.text)
        self.assertNotIn("Home | About", doc.text)

    def test_ranking_enforces_domain_filters_exact_match_and_recency(self):
        now = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
        candidates = [
            {
                "title": "Independent music release marketing guide",
                "url": "https://musicbiz.example/guide?utm_source=test",
                "content": "Independent artists use short-form video for music release marketing.",
                "published_date": (now - timedelta(days=1)).isoformat(),
            },
            {
                "title": "Independent music release marketing guide",
                "url": "https://musicbiz.example/guide",
                "content": "Duplicate canonical URL should be deduplicated.",
                "published_date": (now - timedelta(days=1)).isoformat(),
            },
            {
                "title": "Old streaming report from 2024",
                "url": "https://archive.example/old-report",
                "content": "Independent artists music release marketing in 2024.",
                "published_date": "2024-05-01T00:00:00Z",
            },
            {
                "title": "Blocked domain article",
                "url": "https://spam.example/music-release",
                "content": "music release marketing",
                "published_date": now.isoformat(),
            },
        ]
        ranked = rank_results(
            '"music release marketing"',
            candidates,
            topic="news",
            time_range="week",
            filter_by_published_date=True,
            exclude_domains=["spam.example"],
            exact_match=True,
            now=now,
        )
        self.assertEqual(len(ranked), 1)
        self.assertEqual(ranked[0]["url"], "https://musicbiz.example/guide?utm_source=test")
        self.assertGreater(ranked[0]["score"], 0.1)
        self.assertLessEqual(ranked[0]["score"], 1.0)

    def test_chunking_and_query_focused_reranking(self):
        text = "\n\n".join([
            "Paragraph one discusses general studio acoustics and room treatment for vocal booths.",
            "Paragraph two explains royalty splits, PRO registration, and mechanical licensing for independent artists.",
            "Paragraph three covers guitar pedalboard signal chains and analog tape saturation.",
            "Paragraph four details streaming payout rates and distribution metadata for independent artists.",
        ])
        chunks = chunk_text(text, chunk_size=140, overlap=10)
        top = rank_chunks("royalty splits mechanical licensing independent artists", chunks, top_k=2)
        self.assertEqual(len(top), 2)
        self.assertTrue(any("royalty splits" in c for c in top))

    def test_engine_search_advanced_answer_and_ttl_cache(self):
        calls = {"provider": 0, "extract": 0}

        def fake_provider(query, **kwargs):
            calls["provider"] += 1
            return ([
                {
                    "title": "Streaming Royalties Update 2026",
                    "url": "https://musicnews.example/royalties-2026",
                    "content": "Streaming royalties increased for independent labels in late 2026.",
                    "published_date": "2026-12-19T12:00:00Z",
                },
            ], [])

        def fake_extract(url, **kwargs):
            calls["extract"] += 1
            return ExtractedDocument(
                url=url,
                canonical_url=canonicalize_url(url),
                title="Streaming Royalties Update 2026",
                description="Royalty growth.",
                markdown="# Royalties\n\nIndependent labels saw a 14% royalty payout increase in Q4 2026.",
                text="Royalties\n\nIndependent labels saw a 14% royalty payout increase in Q4 2026.",
                published_date="2026-12-19T12:00:00Z",
                favicon="https://musicnews.example/favicon.ico",
                images=["https://musicnews.example/img.png"],
                links=["https://musicnews.example/details"],
            )

        engine = MaxCoreSearchEngine(provider_fn=fake_provider, extractor_fn=fake_extract)
        res1 = engine.search(
            "latest streaming royalties update 2026",
            search_depth="advanced",
            include_answer=True,
            include_raw_content="markdown",
            include_images=True,
            include_favicon=True,
            auto_parameters=True,
        )
        self.assertEqual(len(res1["results"]), 1)
        self.assertEqual(res1["usage"]["credits"], 0)
        self.assertEqual(res1["usage"]["provider"], "maxcore_first_party")
        self.assertIn("14% royalty payout increase", res1["results"][0]["content"])
        self.assertIsNotNone(res1["answer"])
        self.assertIn("[1]", res1["answer"])
        self.assertEqual(res1["auto_parameters"]["topic"], "news")
        self.assertEqual(calls["provider"], 1)
        self.assertEqual(calls["extract"], 1)

        # Second identical call hits cache
        res2 = engine.search(
            "latest streaming royalties update 2026",
            search_depth="advanced",
            include_answer=True,
            include_raw_content="markdown",
            include_images=True,
            include_favicon=True,
            auto_parameters=True,
        )
        self.assertTrue(res2.get("cached"))
        self.assertEqual(calls["provider"], 1)

        # max_age_hours=0 bypasses cache
        engine.search(
            "latest streaming royalties update 2026",
            search_depth="advanced",
            include_answer=True,
            include_raw_content="markdown",
            include_images=True,
            include_favicon=True,
            auto_parameters=True,
            max_age_hours=0,
        )
        self.assertEqual(calls["provider"], 2)

    def test_engine_extract_map_and_crawl(self):
        pages = {
            "https://docs.example/": ExtractedDocument(
                url="https://docs.example/",
                canonical_url="https://docs.example/",
                title="Docs Home",
                description="",
                markdown="Welcome to docs.",
                text="Welcome to docs.",
                links=["https://docs.example/api", "https://external.other/skip"],
            ),
            "https://docs.example/api": ExtractedDocument(
                url="https://docs.example/api",
                canonical_url="https://docs.example/api",
                title="API Reference",
                description="",
                markdown="Use POST /api/search with query and max_results.",
                text="Use POST /api/search with query and max_results.",
                links=[],
            ),
        }

        def fake_extract(url, **kwargs):
            if url not in pages:
                raise RuntimeError("not found")
            return pages[url]

        engine = MaxCoreSearchEngine(extractor_fn=fake_extract)

        ext = engine.extract(["https://docs.example/api", "https://docs.example/missing"], query="api search")
        self.assertEqual(len(ext["results"]), 1)
        self.assertEqual(len(ext["failed_results"]), 1)
        self.assertIn("POST /api/search", ext["results"][0]["raw_content"])

        mapped = engine.map_site("https://docs.example/", max_depth=2, allow_external=False)
        self.assertEqual(mapped["results"], ["https://docs.example/", "https://docs.example/api"])

        crawled = engine.crawl("https://docs.example/", instructions="search endpoint", max_depth=2)
        self.assertEqual(len(crawled["results"]), 2)

    def test_awareness_platform_discovery_first_party_provider_integration(self):
        env = {
            SEARCH_OPT_IN: "1",
            FIRST_PARTY_SEARCH_SETTING: "1",
            "EXA_API_KEY": "fixture-exa",
            "TAVILY_API_KEY": "fixture-tavily",
        }
        state = provider_state(env)
        self.assertTrue(state["enabled"])
        # First-party search supersedes external Tavily fallback
        self.assertEqual(state["providers"], ["exa", "maxcore_search"])
        self.assertNotIn("tavily", state["providers"])
        self.assertEqual(source_name("maxcore_search", "youtube"), "platform_discovery_maxcore_search_youtube")

        env_only_first_party = {
            SEARCH_OPT_IN: "1",
            SEARCH_PROVIDER_SETTING: "maxcore_search",
        }
        specs = source_specs(env_only_first_party)
        self.assertEqual(len(specs), 8)
        self.assertTrue(all(v[1] == "maxcore://search/v1" for v in specs.values()))

        fake_doc = {
            "results": [
                {
                    "title": "Independent Artist Live Session on YouTube",
                    "url": "https://www.youtube.com/watch?v=abc12345678",
                    "content": "Independent music artist debuts new live studio release and creator breakdown.",
                    "score": 0.91,
                    "published_date": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                }
            ]
        }
        with patch.dict(os.environ, env_only_first_party, clear=True):
            with patch("ai_model.search.search", return_value=fake_doc):
                rows = platform_search("maxcore_search", "youtube")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows.provider_used, "maxcore_search")
        self.assertEqual(rows[0]["discovery"]["provider"], "maxcore_search")

    def test_void_input_tag_does_not_drop_following_article_content(self):
        sample = (
            '<html><body><header><form><input type="search" name="q"></form></header>'
            '<article><h1>Real Article</h1><p>Body paragraph survives input tag.</p>'
            '<a href="/next">Next Page</a></article></body></html>'
        )
        doc = extract_html(sample, "https://news.example/story")
        self.assertIn("# Real Article", doc.markdown)
        self.assertIn("Body paragraph survives input tag.", doc.text)
        self.assertIn("https://news.example/next", doc.links)

    def test_invalid_path_regex_raises_value_error(self):
        engine = MaxCoreSearchEngine()
        with self.assertRaises(ValueError):
            engine.map_site("https://docs.example/", select_paths=["[unclosed"])

    def test_cache_key_distinguishes_favicon_and_explicit_tavily_override(self):
        calls = {"n": 0}

        def fake_provider(query, **kwargs):
            calls["n"] += 1
            return ([{"title": "T", "url": "https://a.example/p", "content": "Streaming news update."}], [])

        engine = MaxCoreSearchEngine(provider_fn=fake_provider)
        r1 = engine.search("streaming news", include_favicon=False)
        r2 = engine.search("streaming news", include_favicon=True)
        self.assertNotIn("favicon", r1["results"][0])
        self.assertIn("favicon", r2["results"][0])
        self.assertEqual(calls["n"], 2)

        env = {
            SEARCH_OPT_IN: "1",
            FIRST_PARTY_SEARCH_SETTING: "1",
            SEARCH_PROVIDER_SETTING: "tavily",
            "TAVILY_API_KEY": "fixture-tavily",
        }
        state = provider_state(env)
        self.assertTrue(state["enabled"])
        self.assertEqual(state["provider"], "tavily")


if __name__ == "__main__":
    unittest.main()
