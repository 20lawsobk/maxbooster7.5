"""MaxCore First-Party Search, Extract, Map, and Crawl Engine."""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
import uuid
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Callable
from urllib.parse import urlsplit

from .extract import (
    ExtractedDocument,
    SafeHTTPError,
    canonicalize_url,
    chunk_text,
    extract_domain,
    fetch_and_extract,
)
from .providers import federated_search
from .ranking import rank_chunks, rank_results, synthesize_answer

_VALID_DEPTHS = frozenset({"ultra-fast", "fast", "basic", "advanced"})
_VALID_TOPICS = frozenset({"general", "news", "finance"})
_VALID_DOMAIN_MODES = frozenset({"restrict", "prefer"})
_NEWS_HINT_RE = re.compile(
    r"\b(latest|breaking|today|yesterday|this week|news|announced|released|report|trending|update)\b",
    re.IGNORECASE,
)


def _infer_auto_parameters(query: str) -> dict[str, Any]:
    """Automatically tune topic, time_range, and search_depth from query intent."""
    inferred: dict[str, Any] = {}
    q = (query or "").strip()
    if _NEWS_HINT_RE.search(q):
        inferred["topic"] = "news"
        inferred["time_range"] = "week"
    if len(q.split()) >= 8 or "?" in q:
        inferred["search_depth"] = "advanced"
    return inferred


class MaxCoreSearchEngine:
    """First-party Tavily-compatible search, extract, map, and crawl engine."""

    def __init__(
        self,
        *,
        provider_fn: Callable[..., tuple[list[dict[str, Any]], list[dict[str, str]]]] | None = None,
        extractor_fn: Callable[..., ExtractedDocument] | None = None,
        max_cache_entries: int = 256,
    ) -> None:
        self._provider_fn = provider_fn or federated_search
        self._extractor_fn = extractor_fn or fetch_and_extract
        self._max_cache_entries = max(16, int(max_cache_entries))
        self._cache: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
        self._lock = threading.Lock()
        self._stats = {
            "searches": 0,
            "extracts": 0,
            "maps": 0,
            "crawls": 0,
            "cache_hits": 0,
        }

    def _cache_key(self, params: dict[str, Any]) -> str:
        stable = json.dumps(params, sort_keys=True, default=str)
        return hashlib.sha256(stable.encode("utf-8")).hexdigest()

    def _cache_get(self, key: str, max_age_hours: int | None) -> dict[str, Any] | None:
        if max_age_hours == 0:
            return None
        with self._lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            saved_at, payload = entry
            age_hours = (time.time() - saved_at) / 3600.0
            limit = 1.0 if max_age_hours is None else (float("inf") if max_age_hours < 0 else float(max_age_hours))
            if age_hours > limit:
                self._cache.pop(key, None)
                return None
            self._cache.move_to_end(key)
            self._stats["cache_hits"] += 1
            return dict(payload)

    def _cache_put(self, key: str, payload: dict[str, Any]) -> None:
        with self._lock:
            self._cache[key] = (time.time(), dict(payload))
            self._cache.move_to_end(key)
            while len(self._cache) > self._max_cache_entries:
                self._cache.popitem(last=False)

    def status(self) -> dict[str, Any]:
        with self._lock:
            stats = dict(self._stats)
            cached = len(self._cache)
        return {
            "provider": "maxcore_first_party",
            "ready": True,
            "external_api_key_required": False,
            "credits_limit": None,
            "capabilities": ["search", "extract", "map", "crawl", "answer_synthesis", "chunk_reranking"],
            "backends": ["bing_web", "bing_news", "google_news", "wikipedia"],
            "cache_entries": cached,
            "stats": stats,
        }

    def search(
        self,
        query: str,
        *,
        search_depth: str = "basic",
        chunks_per_source: int = 3,
        max_results: int = 10,
        topic: str = "general",
        time_range: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        include_published_date: bool = False,
        filter_by_published_date: bool = False,
        max_age_hours: int | None = None,
        include_answer: bool | str = False,
        include_raw_content: bool | str = False,
        include_images: bool = False,
        include_favicon: bool = False,
        include_domains: list[str] | None = None,
        exclude_domains: list[str] | None = None,
        include_domains_mode: str = "restrict",
        auto_parameters: bool = False,
        exact_match: bool = False,
        timeout: float = 10.0,
    ) -> dict[str, Any]:
        """Execute a Tavily-compatible + enhanced first-party web search."""
        started = time.monotonic()
        q = str(query or "").strip()
        if not q:
            raise ValueError("query is required")

        auto_applied: dict[str, Any] = {}
        if auto_parameters:
            auto_applied = _infer_auto_parameters(q)
            if topic == "general" and "topic" in auto_applied:
                topic = auto_applied["topic"]
            if time_range is None and "time_range" in auto_applied:
                time_range = auto_applied["time_range"]
            if search_depth == "basic" and "search_depth" in auto_applied:
                search_depth = auto_applied["search_depth"]

        depth = search_depth if search_depth in _VALID_DEPTHS else "basic"
        cat = topic if topic in _VALID_TOPICS else "general"
        dom_mode = include_domains_mode if include_domains_mode in _VALID_DOMAIN_MODES else "restrict"
        limit = max(0, min(int(max_results), 20))
        chunks_k = max(1, min(int(chunks_per_source), 5))
        clamped_timeout = max(1.0, min(float(timeout), 60.0))
        inc_domains = list(include_domains or [])[:300]
        exc_domains = list(exclude_domains or [])[:150]

        cache_key = self._cache_key({
            "q": q, "depth": depth, "chunks": chunks_k, "limit": limit,
            "topic": cat, "time_range": time_range, "start_date": start_date,
            "end_date": end_date, "filter_date": bool(filter_by_published_date),
            "inc": inc_domains, "exc": exc_domains, "dom_mode": dom_mode,
            "exact": bool(exact_match), "raw": str(include_raw_content),
            "answer": str(include_answer), "images": bool(include_images),
            "favicon": bool(include_favicon), "pub_date": bool(include_published_date),
            "auto_params": bool(auto_parameters),
        })
        cached = self._cache_get(cache_key, max_age_hours)
        if cached is not None:
            cached["response_time"] = round(time.monotonic() - started, 3)
            cached["cached"] = True
            return cached

        if max_age_hours is not None and max_age_hours < 0:
            return {
                "query": q,
                "answer": None,
                "images": [],
                "results": [],
                "response_time": round(time.monotonic() - started, 3),
                "request_id": str(uuid.uuid4()),
                "usage": {"credits": 0, "provider": "maxcore_first_party"},
                "cached": False,
            }

        with self._lock:
            self._stats["searches"] += 1

        candidates, engine_errors = self._provider_fn(
            q,
            topic=cat,
            search_depth=depth,
            time_range=time_range,
            include_domains=inc_domains if dom_mode == "restrict" else None,
            timeout=clamped_timeout,
        )

        ranked = rank_results(
            q,
            candidates,
            topic=cat,
            time_range=time_range,
            start_date=start_date,
            end_date=end_date,
            filter_by_published_date=filter_by_published_date,
            include_domains=inc_domains,
            exclude_domains=exc_domains,
            include_domains_mode=dom_mode,
            exact_match=exact_match,
        )[:limit]

        # Deep enrichment: when search_depth == "advanced" or raw_content requested,
        # fetch top pages in parallel to produce query-reranked semantic chunks.
        need_extract = bool(include_raw_content) or depth == "advanced"
        extracted_by_url: dict[str, ExtractedDocument] = {}
        if need_extract and ranked:
            enrich_targets = ranked[: min(len(ranked), 5 if depth == "advanced" else limit)]
            with ThreadPoolExecutor(max_workers=min(5, len(enrich_targets))) as pool:
                futs = {
                    pool.submit(self._extractor_fn, item["url"], timeout=min(clamped_timeout, 8.0)): item["url"]
                    for item in enrich_targets
                }
                try:
                    for fut in as_completed(futs, timeout=min(clamped_timeout + 2.0, 12.0)):
                        url = futs[fut]
                        try:
                            extracted_by_url[url] = fut.result()
                        except Exception:
                            pass
                except TimeoutError:
                    for fut in futs:
                        if not fut.done():
                            fut.cancel()

        raw_mode = "text" if include_raw_content == "text" else "markdown"
        top_images: list[dict[str, str]] = []
        final_results: list[dict[str, Any]] = []

        for item in ranked:
            url = item["url"]
            doc = extracted_by_url.get(url)
            content = str(item.get("content") or "")
            raw_content: str | None = None
            pub_date = item.get("published_date")
            favicon: str | None = None
            item_images: list[str] = []

            if doc is not None:
                body = doc.text if raw_mode == "text" else doc.markdown
                if body:
                    chunks = chunk_text(body)
                    top_chunks = rank_chunks(q, chunks, top_k=chunks_k)
                    if top_chunks:
                        content = " [...] ".join(top_chunks)
                    if include_raw_content:
                        raw_content = body
                if not pub_date and doc.published_date:
                    pub_date = doc.published_date
                favicon = doc.favicon
                item_images = doc.images[:5]
                if include_images:
                    for img_url in item_images[:2]:
                        if len(top_images) < 10:
                            top_images.append({"url": img_url, "description": item.get("title") or ""})

            if not favicon and include_favicon:
                parts = urlsplit(url)
                if parts.scheme in {"http", "https"} and parts.netloc:
                    favicon = f"{parts.scheme}://{parts.netloc}/favicon.ico"

            entry: dict[str, Any] = {
                "id": hashlib.sha256(url.encode("utf-8")).hexdigest()[:16],
                "title": item.get("title") or (doc.title if doc else ""),
                "url": url,
                "content": content,
                "score": item["score"],
                "raw_content": raw_content,
            }
            if include_published_date or pub_date:
                entry["published_date"] = pub_date
            if include_favicon:
                entry["favicon"] = favicon
            if include_images:
                entry["images"] = item_images
            final_results.append(entry)

        answer: str | None = None
        if include_answer:
            ans_mode = "advanced" if include_answer == "advanced" else "basic"
            answer = synthesize_answer(q, final_results, mode=ans_mode)

        response: dict[str, Any] = {
            "query": q,
            "answer": answer,
            "images": top_images if include_images else [],
            "results": final_results,
            "response_time": round(time.monotonic() - started, 3),
            "request_id": str(uuid.uuid4()),
            "usage": {"credits": 0, "provider": "maxcore_first_party"},
        }
        if auto_parameters:
            response["auto_parameters"] = auto_applied
        if engine_errors:
            response["engine_errors"] = engine_errors

        if final_results:
            self._cache_put(cache_key, response)
        return response

    def extract(
        self,
        urls: str | list[str],
        *,
        query: str | None = None,
        chunks_per_source: int = 3,
        extract_depth: str = "basic",
        format: str = "markdown",
        include_images: bool = False,
        include_favicon: bool = False,
        include_published_date: bool = False,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Extract clean Markdown/text and optional query-reranked chunks from 1-20 URLs."""
        started = time.monotonic()
        url_list = [urls] if isinstance(urls, str) else list(urls or [])
        url_list = [str(u).strip() for u in url_list if str(u).strip()][:20]
        if not url_list:
            raise ValueError("urls is required")

        with self._lock:
            self._stats["extracts"] += 1

        chunks_k = max(1, min(int(chunks_per_source), 5))
        per_url_timeout = max(1.0, min(float(timeout), 60.0))
        results: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []

        workers = min(6, len(url_list))
        waves = (len(url_list) + workers - 1) // workers
        batch_timeout = min(per_url_timeout * waves + 5.0, 90.0)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futs = {pool.submit(self._extractor_fn, u, timeout=per_url_timeout): u for u in url_list}
            completed_futs: set[Any] = set()
            try:
                for fut in as_completed(futs, timeout=batch_timeout):
                    completed_futs.add(fut)
                    u = futs[fut]
                    try:
                        doc = fut.result()
                        raw = doc.text if format == "text" else doc.markdown
                        if query and raw:
                            chunks = chunk_text(raw)
                            top = rank_chunks(query, chunks, top_k=chunks_k)
                            if top:
                                raw = " [...] ".join(top)
                        entry: dict[str, Any] = {
                            "url": doc.url,
                            "title": doc.title,
                            "raw_content": raw,
                        }
                        if include_images:
                            entry["images"] = doc.images
                        if include_favicon:
                            entry["favicon"] = doc.favicon
                        if include_published_date:
                            entry["published_date"] = doc.published_date
                        results.append(entry)
                    except (SafeHTTPError, Exception) as exc:
                        failed.append({"url": u, "error": str(exc) or type(exc).__name__})
            except TimeoutError:
                for fut, u in futs.items():
                    if fut not in completed_futs:
                        fut.cancel()
                        failed.append({"url": u, "error": "TimeoutError"})

        return {
            "results": results,
            "failed_results": failed,
            "response_time": round(time.monotonic() - started, 3),
            "request_id": str(uuid.uuid4()),
            "usage": {"credits": 0, "provider": "maxcore_first_party"},
        }

    def map_site(
        self,
        url: str,
        *,
        max_depth: int = 1,
        max_breadth: int = 20,
        limit: int = 50,
        select_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        allow_external: bool = False,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Graph-based URL discovery for a site (Tavily /map compatible)."""
        started = time.monotonic()
        discovered = self._traverse(
            url,
            max_depth=max_depth,
            max_breadth=max_breadth,
            limit=limit,
            select_paths=select_paths,
            exclude_paths=exclude_paths,
            allow_external=allow_external,
            timeout=timeout,
            keep_content=False,
        )
        with self._lock:
            self._stats["maps"] += 1
        return {
            "base_url": url,
            "results": [item["url"] for item in discovered],
            "response_time": round(time.monotonic() - started, 3),
            "request_id": str(uuid.uuid4()),
            "usage": {"credits": 0, "provider": "maxcore_first_party"},
        }

    def crawl(
        self,
        url: str,
        *,
        instructions: str | None = None,
        max_depth: int = 1,
        max_breadth: int = 10,
        limit: int = 20,
        chunks_per_source: int = 3,
        select_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        allow_external: bool = False,
        format: str = "markdown",
        timeout: float = 20.0,
    ) -> dict[str, Any]:
        """Graph-based website crawl with extraction & optional instruction chunking."""
        started = time.monotonic()
        discovered = self._traverse(
            url,
            max_depth=max_depth,
            max_breadth=max_breadth,
            limit=limit,
            select_paths=select_paths,
            exclude_paths=exclude_paths,
            allow_external=allow_external,
            timeout=timeout,
            keep_content=True,
            instructions=instructions,
            chunks_per_source=chunks_per_source,
            format=format,
        )
        with self._lock:
            self._stats["crawls"] += 1
        return {
            "base_url": url,
            "results": discovered,
            "response_time": round(time.monotonic() - started, 3),
            "request_id": str(uuid.uuid4()),
            "usage": {"credits": 0, "provider": "maxcore_first_party"},
        }

    def _traverse(
        self,
        start_url: str,
        *,
        max_depth: int,
        max_breadth: int,
        limit: int,
        select_paths: list[str] | None,
        exclude_paths: list[str] | None,
        allow_external: bool,
        timeout: float,
        keep_content: bool,
        instructions: str | None = None,
        chunks_per_source: int = 3,
        format: str = "markdown",
    ) -> list[dict[str, Any]]:
        root_url = str(start_url or "").strip()
        if not root_url.startswith(("http://", "https://")):
            raise ValueError("url must be an http(s) URL")
        root_domain = extract_domain(root_url)
        max_d = max(1, min(int(max_depth), 3))
        max_b = max(1, min(int(max_breadth), 50))
        max_n = max(1, min(int(limit), 100))
        sel_re = self._compile_path_patterns(select_paths, "select_paths")
        exc_re = self._compile_path_patterns(exclude_paths, "exclude_paths")
        deadline = time.monotonic() + max(2.0, min(float(timeout), 60.0))

        visited: set[str] = {canonicalize_url(root_url)}
        queue: deque[tuple[str, int]] = deque([(root_url, 0)])
        collected: list[dict[str, Any]] = []

        while queue and len(collected) < max_n and time.monotonic() < deadline:
            batch: list[tuple[str, int]] = []
            while queue and len(batch) < 4 and len(collected) + len(batch) < max_n:
                batch.append(queue.popleft())

            with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                futs = {
                    pool.submit(self._extractor_fn, u, timeout=max(2.0, min(8.0, deadline - time.monotonic()))): (u, d)
                    for u, d in batch
                }
                for fut in as_completed(futs):
                    u, depth = futs[fut]
                    try:
                        doc = fut.result()
                    except Exception:
                        continue
                    if keep_content:
                        raw = doc.text if format == "text" else doc.markdown
                        if instructions and raw:
                            chunks = chunk_text(raw)
                            top = rank_chunks(instructions, chunks, top_k=max(1, min(int(chunks_per_source), 5)))
                            if top:
                                raw = " [...] ".join(top)
                        collected.append({"url": doc.url, "title": doc.title, "raw_content": raw})
                    else:
                        collected.append({"url": doc.url})

                    if depth + 1 >= max_d:
                        continue
                    added_here = 0
                    for link in doc.links:
                        if added_here >= max_b or len(visited) >= max_n * 3:
                            break
                        if not allow_external and extract_domain(link) != root_domain:
                            continue
                        path = urlsplit(link).path or "/"
                        if sel_re and not any(r.search(path) for r in sel_re):
                            continue
                        if exc_re and any(r.search(path) for r in exc_re):
                            continue
                        canon = canonicalize_url(link)
                        if canon and canon not in visited:
                            visited.add(canon)
                            queue.append((link, depth + 1))
                            added_here += 1

        return collected[:max_n]

    @staticmethod
    def _compile_path_patterns(patterns: list[str] | None, field_name: str) -> list[re.Pattern[str]]:
        compiled: list[re.Pattern[str]] = []
        for raw in (patterns or [])[:20]:
            pat = str(raw or "")
            if not pat:
                continue
            if len(pat) > 200:
                raise ValueError(f"{field_name} pattern exceeds 200 characters")
            try:
                compiled.append(re.compile(pat))
            except re.error as exc:
                raise ValueError(f"invalid regex in {field_name}: {exc}") from exc
        return compiled


_DEFAULT_ENGINE = MaxCoreSearchEngine()


def default_engine() -> MaxCoreSearchEngine:
    return _DEFAULT_ENGINE


def search(query: str, **kwargs: Any) -> dict[str, Any]:
    return _DEFAULT_ENGINE.search(query, **kwargs)


def extract(urls: str | list[str], **kwargs: Any) -> dict[str, Any]:
    return _DEFAULT_ENGINE.extract(urls, **kwargs)


def map_site(url: str, **kwargs: Any) -> dict[str, Any]:
    return _DEFAULT_ENGINE.map_site(url, **kwargs)


def crawl(url: str, **kwargs: Any) -> dict[str, Any]:
    return _DEFAULT_ENGINE.crawl(url, **kwargs)


def search_status() -> dict[str, Any]:
    return _DEFAULT_ENGINE.status()
