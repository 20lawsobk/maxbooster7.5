"""MaxCore First-Party Search, Extract, Map, and Crawl Engine.

A 100% first-party replacement for Tavily Search/Extract/Crawl/Map built directly
into MaxCore with zero external API keys, zero credit limits, SSRF-safe fetching,
federated multi-engine retrieval, HTML-to-Markdown extraction, query-focused
semantic chunking, hybrid BM25 + recency + domain reranking, and citation-
grounded answer synthesis.
"""

from .engine import (
    MaxCoreSearchEngine,
    crawl,
    default_engine,
    extract,
    map_site,
    search,
    search_status,
)
from .extract import (
    ExtractedDocument,
    canonicalize_url,
    chunk_text,
    extract_html,
    fetch_and_extract,
)
from .ranking import (
    bm25_scores,
    deduplicate_candidates,
    parse_published_date,
    rank_chunks,
    rank_results,
    synthesize_answer,
)

__all__ = [
    "ExtractedDocument",
    "MaxCoreSearchEngine",
    "bm25_scores",
    "canonicalize_url",
    "chunk_text",
    "crawl",
    "deduplicate_candidates",
    "default_engine",
    "extract",
    "extract_html",
    "fetch_and_extract",
    "map_site",
    "parse_published_date",
    "rank_chunks",
    "rank_results",
    "search",
    "search_status",
    "synthesize_answer",
]
