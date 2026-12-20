"""Federated first-party retrieval providers routed through MaxCore safe_http.

All retrieval uses zero-API-key public search/news/reference indexes over
MaxCore's SSRF-safe HTTP client (IP-pinned, private-IP blocked, bounded size).
"""

from __future__ import annotations

import html
import json
import re
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any
from urllib.parse import parse_qs, quote_plus, unquote, urlencode, urlsplit

from ai_model.native_analysis.safe_http import SafeHTTPError, fetch_bytes

_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) MaxCoreSearch/1.0"
_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(text: str | None) -> str:
    if not text:
        return ""
    cleaned = _TAG_RE.sub(" ", html.unescape(text))
    return re.sub(r"\s+", " ", cleaned).strip()


def _decode_bing_redirect(url: str) -> str:
    """Extract canonical destination URL from Bing apiclick redirect links."""
    if not url:
        return ""
    try:
        parts = urlsplit(url)
        if "bing.com" in (parts.hostname or "").lower() and "apiclick" in parts.path.lower():
            qs = parse_qs(parts.query)
            target = qs.get("url", [None])[0]
            if target:
                decoded = unquote(target)
                if decoded.startswith(("http://", "https://")):
                    return decoded
    except ValueError:
        pass
    return url


def _fetch_xml(url: str, *, timeout: float = 8.0) -> ET.Element:
    from ai_model.safe_feed_xml import parse_feed_xml
    raw, _ = fetch_bytes(
        url,
        max_bytes=1_024 * 1_024,
        allowed_content_types=("application/rss+xml", "application/xml", "text/xml", "application/atom+xml", "text/html"),
        deadline_seconds=timeout,
        max_redirects=3,
        headers={"User-Agent": _UA},
    )
    return parse_feed_xml(raw)


def _fetch_json(url: str, *, timeout: float = 8.0) -> Any:
    raw, _ = fetch_bytes(
        url,
        max_bytes=512 * 1024,
        allowed_content_types=("application/json", "text/plain"),
        deadline_seconds=timeout,
        max_redirects=2,
        headers={"User-Agent": _UA},
    )
    return json.loads(raw.decode("utf-8", errors="replace"))


def _build_domain_query(query: str, include_domains: list[str] | None) -> str:
    domains = [
        re.sub(r"^https?://", "", str(d).strip().lower()).split("/", 1)[0].rstrip(".")
        for d in (include_domains or [])
        if str(d).strip()
    ]
    if not domains:
        return query
    if len(domains) == 1:
        return f"site:{domains[0]} {query}"
    clause = " OR ".join(f"site:{d}" for d in domains[:5])
    return f"({clause}) {query}"


def fetch_bing_web(
    query: str,
    *,
    include_domains: list[str] | None = None,
    max_items: int = 15,
    timeout: float = 8.0,
) -> list[dict[str, Any]]:
    """Query Bing Web RSS index with optional site: domain filtering."""
    q = _build_domain_query(query, include_domains)
    url = f"https://www.bing.com/search?{urlencode({'q': q, 'format': 'rss'})}"
    root = _fetch_xml(url, timeout=timeout)
    results: list[dict[str, Any]] = []
    for item in root.findall(".//item")[:max_items]:
        title = _strip_html(item.findtext("title"))
        link = _decode_bing_redirect((item.findtext("link") or "").strip())
        desc = _strip_html(item.findtext("description"))
        pub = (item.findtext("pubDate") or "").strip() or None
        if title and link.startswith(("http://", "https://")):
            results.append({
                "title": title,
                "url": link,
                "content": desc or title,
                "published_date": pub,
                "source_engine": "bing_web",
            })
    return results


def fetch_bing_news(
    query: str,
    *,
    include_domains: list[str] | None = None,
    max_items: int = 15,
    timeout: float = 8.0,
) -> list[dict[str, Any]]:
    """Query Bing News RSS and decode canonical publisher URLs directly."""
    q = _build_domain_query(query, include_domains)
    url = f"https://www.bing.com/news/search?{urlencode({'q': q, 'format': 'rss'})}"
    root = _fetch_xml(url, timeout=timeout)
    results: list[dict[str, Any]] = []
    for item in root.findall(".//item")[:max_items]:
        title = _strip_html(item.findtext("title"))
        link = _decode_bing_redirect((item.findtext("link") or "").strip())
        desc = _strip_html(item.findtext("description"))
        pub = (item.findtext("pubDate") or "").strip() or None
        if title and link.startswith(("http://", "https://")):
            results.append({
                "title": title,
                "url": link,
                "content": desc or title,
                "published_date": pub,
                "source_engine": "bing_news",
            })
    return results


def fetch_google_news(
    query: str,
    *,
    time_range: str | None = None,
    include_domains: list[str] | None = None,
    max_items: int = 20,
    timeout: float = 8.0,
) -> list[dict[str, Any]]:
    """Query Google News RSS with time-window operators (when:1d/7d/30d)."""
    q = _build_domain_query(query, include_domains)
    when_map = {"day": "1d", "d": "1d", "week": "7d", "w": "7d", "month": "30d", "m": "30d", "year": "1y", "y": "1y"}
    when = when_map.get(str(time_range or "").strip().lower())
    if when and "when:" not in q:
        q = f"{q} when:{when}"
    url = (
        "https://news.google.com/rss/search?"
        + urlencode({"q": q, "hl": "en-US", "gl": "US", "ceid": "US:en"})
    )
    root = _fetch_xml(url, timeout=timeout)
    results: list[dict[str, Any]] = []
    for item in root.findall(".//item")[:max_items]:
        title = _strip_html(item.findtext("title"))
        link = (item.findtext("link") or "").strip()
        desc = _strip_html(item.findtext("description"))
        pub = (item.findtext("pubDate") or "").strip() or None
        source_el = item.find("source")
        source_url = (source_el.get("url") or "").strip() if source_el is not None else ""
        # Prefer direct article URL; if Google News wraps it and include_domains is set,
        # keep source_url metadata for transparency.
        if title and link.startswith(("http://", "https://")):
            results.append({
                "title": title,
                "url": link,
                "content": desc or title,
                "published_date": pub,
                "source_origin": source_url or None,
                "source_engine": "google_news",
            })
    return results


def fetch_wikipedia(
    query: str,
    *,
    max_items: int = 5,
    timeout: float = 6.0,
) -> list[dict[str, Any]]:
    """Query Wikipedia public Search API for authoritative background context."""
    url = (
        "https://en.wikipedia.org/w/api.php?"
        + urlencode({
            "action": "query",
            "list": "search",
            "srsearch": query,
            "format": "json",
            "srlimit": str(max(1, min(max_items, 10))),
        })
    )
    data = _fetch_json(url, timeout=timeout)
    rows = data.get("query", {}).get("search", []) if isinstance(data, dict) else []
    results: list[dict[str, Any]] = []
    for row in rows:
        title = str(row.get("title") or "").strip()
        snippet = _strip_html(row.get("snippet"))
        ts = str(row.get("timestamp") or "").strip() or None
        if title:
            page_url = f"https://en.wikipedia.org/wiki/{quote_plus(title.replace(' ', '_'))}"
            results.append({
                "title": title,
                "url": page_url,
                "content": snippet or title,
                "published_date": ts,
                "source_engine": "wikipedia",
            })
    return results


def federated_search(
    query: str,
    *,
    topic: str = "general",
    search_depth: str = "basic",
    time_range: str | None = None,
    include_domains: list[str] | None = None,
    timeout: float = 9.0,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Fan out across multiple first-party public search backends in parallel."""
    tasks: list[tuple[str, Any]] = []
    inc = [d for d in (include_domains or []) if str(d).strip()]

    if topic == "news":
        tasks.append(("bing_news", lambda: fetch_bing_news(query, include_domains=inc, timeout=timeout)))
        tasks.append(("google_news", lambda: fetch_google_news(query, time_range=time_range, include_domains=inc, timeout=timeout)))
        if search_depth in {"basic", "advanced"} or inc:
            tasks.append(("bing_web", lambda: fetch_bing_web(query, include_domains=inc, timeout=timeout)))
    else:
        tasks.append(("bing_web", lambda: fetch_bing_web(query, include_domains=inc, timeout=timeout)))
        if search_depth != "ultra-fast":
            tasks.append(("bing_news", lambda: fetch_bing_news(query, include_domains=inc, timeout=timeout)))
        if search_depth in {"basic", "advanced"} and not inc:
            tasks.append(("wikipedia", lambda: fetch_wikipedia(query, timeout=min(timeout, 6.0))))
        if search_depth == "advanced":
            tasks.append(("google_news", lambda: fetch_google_news(query, time_range=time_range, include_domains=inc, timeout=timeout)))

    candidates: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    with ThreadPoolExecutor(max_workers=max(1, len(tasks))) as pool:
        future_map = {pool.submit(fn): name for name, fn in tasks}
        completed_futs: set[Any] = set()
        try:
            for fut in as_completed(future_map, timeout=max(1.0, float(timeout)) + 2.0):
                completed_futs.add(fut)
                name = future_map[fut]
                try:
                    rows = fut.result()
                    if rows:
                        candidates.extend(rows)
                except (SafeHTTPError, ET.ParseError, ValueError, OSError, Exception) as exc:
                    errors.append({"engine": name, "error": type(exc).__name__})
        except TimeoutError:
            for fut, name in future_map.items():
                if fut not in completed_futs:
                    fut.cancel()
                    errors.append({"engine": name, "error": "TimeoutError"})

    return candidates, errors
