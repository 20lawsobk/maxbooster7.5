"""Hybrid BM25 + phrase + recency + domain-preference reranking & answer synthesis."""

from __future__ import annotations

import email.utils
import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from .extract import canonicalize_url, extract_domain

_STOPWORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has",
    "he", "in", "is", "it", "its", "of", "on", "or", "that", "the", "to",
    "was", "were", "will", "with", "this", "these", "those", "about", "into",
    "over", "after", "before", "between", "through", "during", "what", "how",
})

_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_+#.-]*", re.IGNORECASE)
_QUOTED_RE = re.compile(r'"([^"]+)"')


def tokenize(text: str, *, drop_stopwords: bool = True) -> list[str]:
    tokens = [m.group(0).lower() for m in _TOKEN_RE.finditer(text or "")]
    if drop_stopwords:
        filtered = [t for t in tokens if len(t) > 1 and t not in _STOPWORDS]
        return filtered or tokens
    return tokens


def extract_quoted_phrases(query: str) -> list[str]:
    return [m.group(1).strip().lower() for m in _QUOTED_RE.finditer(query or "") if m.group(1).strip()]


def parse_published_date(raw: str | None) -> datetime | None:
    """Parse RFC 2822, ISO 8601, or YYYY-MM-DD dates into UTC datetime."""
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    # ISO 8601
    try:
        iso = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        pass
    # RFC 2822 (RSS pubDate)
    try:
        dt = email.utils.parsedate_to_datetime(s)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        pass
    # Bare YYYY-MM-DD prefix
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        try:
            return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), tzinfo=timezone.utc)
        except ValueError:
            return None
    return None


def time_range_cutoff(
    time_range: str | None,
    start_date: str | None = None,
    end_date: str | None = None,
    now: datetime | None = None,
) -> tuple[datetime | None, datetime | None]:
    """Compute (start_utc, end_utc) date bounds from Tavily-compatible params."""
    ref = now or datetime.now(timezone.utc)
    start_dt = parse_published_date(start_date) if start_date else None
    end_dt = parse_published_date(end_date) if end_date else None
    if end_dt is not None and end_date and len(end_date.strip()) == 10:
        end_dt = end_dt + timedelta(hours=23, minutes=59, seconds=59)

    if time_range and start_dt is None:
        key = str(time_range).strip().lower()
        days_map = {
            "day": 1, "d": 1,
            "week": 7, "w": 7,
            "month": 30, "m": 30,
            "year": 365, "y": 365,
        }
        days = days_map.get(key)
        if days is not None:
            start_dt = ref - timedelta(days=days)
    return start_dt, end_dt


def bm25_scores(
    query: str,
    documents: list[str],
    *,
    k1: float = 1.5,
    b: float = 0.75,
) -> list[float]:
    """Compute BM25 relevance scores for documents against query."""
    if not documents:
        return []
    q_terms = tokenize(query)
    if not q_terms:
        return [0.0] * len(documents)

    doc_tokens = [tokenize(doc) for doc in documents]
    n_docs = len(doc_tokens)
    avgdl = sum(len(t) for t in doc_tokens) / max(1, n_docs)

    df: dict[str, int] = {}
    for tokens in doc_tokens:
        for term in set(tokens):
            df[term] = df.get(term, 0) + 1

    scores: list[float] = []
    q_bigrams = {f"{q_terms[i]} {q_terms[i+1]}" for i in range(len(q_terms) - 1)}

    for tokens in doc_tokens:
        dl = len(tokens)
        if dl == 0:
            scores.append(0.0)
            continue
        tf_map: dict[str, int] = {}
        for t in tokens:
            tf_map[t] = tf_map.get(t, 0) + 1

        score = 0.0
        for term in q_terms:
            tf = tf_map.get(term, 0)
            if tf == 0:
                continue
            n_q = df.get(term, 0)
            idf = math.log(1.0 + (n_docs - n_q + 0.5) / (n_q + 0.5))
            denom = tf + k1 * (1.0 - b + b * (dl / max(1.0, avgdl)))
            score += idf * ((tf * (k1 + 1.0)) / max(1e-9, denom))

        # Bigram proximity bonus
        if q_bigrams and len(tokens) >= 2:
            doc_bigrams = {f"{tokens[i]} {tokens[i+1]}" for i in range(len(tokens) - 1)}
            overlap = len(q_bigrams & doc_bigrams)
            if overlap > 0:
                score += 0.45 * overlap

        scores.append(score)
    return scores


def rank_chunks(query: str, chunks: list[str], *, top_k: int = 3) -> list[str]:
    """Select the top_k most query-relevant chunks while preserving reading order."""
    if not chunks or top_k <= 0:
        return []
    if len(chunks) <= top_k:
        return list(chunks)
    if not (query or "").strip():
        return list(chunks[:top_k])
    scores = bm25_scores(query, chunks)
    indexed = sorted(enumerate(scores), key=lambda x: (-x[1], x[0]))[:top_k]
    chosen_indices = sorted(idx for idx, _ in indexed)
    return [chunks[i] for i in chosen_indices]


def domain_matches(host: str, patterns: list[str]) -> bool:
    """Check if host matches any domain pattern (supports subdomains and paths)."""
    h = (host or "").strip().lower()
    if h.startswith("www.") and len(h) > 4:
        h = h[4:]
    if not h:
        return False
    for pat in patterns:
        p = str(pat or "").strip().lower()
        p = re.sub(r"^https?://", "", p).split("/", 1)[0].rstrip(".")
        if p.startswith("www.") and len(p) > 4:
            p = p[4:]
        if not p:
            continue
        if h == p or h.endswith("." + p):
            return True
    return False


def deduplicate_candidates(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate by canonical URL and near-duplicate title Jaccard (>0.85)."""
    seen_urls: set[str] = set()
    seen_title_sets: list[set[str]] = []
    unique: list[dict[str, Any]] = []

    for item in candidates:
        url = str(item.get("url") or "").strip()
        if not url:
            continue
        canon = canonicalize_url(url)
        if not canon or canon in seen_urls:
            continue

        title_tokens = set(tokenize(str(item.get("title") or "")))
        is_dup = False
        if len(title_tokens) >= 4:
            for prev in seen_title_sets:
                union = len(title_tokens | prev)
                if union > 0 and (len(title_tokens & prev) / union) > 0.85:
                    is_dup = True
                    break
        if is_dup:
            continue

        seen_urls.add(canon)
        if len(title_tokens) >= 4:
            seen_title_sets.append(title_tokens)
        item_copy = dict(item)
        item_copy["canonical_url"] = canon
        item_copy["domain"] = extract_domain(url)
        unique.append(item_copy)

    return unique


def rank_results(
    query: str,
    candidates: list[dict[str, Any]],
    *,
    topic: str = "general",
    time_range: str | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
    filter_by_published_date: bool = False,
    include_domains: list[str] | None = None,
    exclude_domains: list[str] | None = None,
    include_domains_mode: str = "restrict",
    exact_match: bool = False,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Filter, score (0.0-1.0 calibrated), and sort search candidates."""
    ref = now or datetime.now(timezone.utc)
    inc = [d for d in (include_domains or []) if str(d).strip()]
    exc = [d for d in (exclude_domains or []) if str(d).strip()]
    start_dt, end_dt = time_range_cutoff(time_range, start_date, end_date, now=ref)
    phrases = extract_quoted_phrases(query) if exact_match else []

    filtered: list[dict[str, Any]] = []
    for item in deduplicate_candidates(candidates):
        dom = item.get("domain") or extract_domain(str(item.get("url") or ""))
        if exc and domain_matches(dom, exc):
            continue
        if inc and include_domains_mode == "restrict" and not domain_matches(dom, inc):
            continue

        haystack = f"{item.get('title', '')} {item.get('content', '')}".lower()
        if phrases and not all(p in haystack for p in phrases):
            continue

        pub_dt = parse_published_date(item.get("published_date"))
        if pub_dt is not None:
            item["published_date"] = pub_dt.isoformat().replace("+00:00", "Z")
            if filter_by_published_date or start_date or end_date:
                if start_dt is not None and pub_dt < start_dt:
                    continue
                if end_dt is not None and pub_dt > end_dt:
                    continue
        elif filter_by_published_date and (start_dt is not None or end_dt is not None):
            continue

        filtered.append(item)

    if not filtered:
        return []

    title_docs = [str(c.get("title") or "") for c in filtered]
    body_docs = [f"{c.get('title') or ''} {c.get('content') or ''}" for c in filtered]
    title_bm25 = bm25_scores(query, title_docs)
    body_bm25 = bm25_scores(query, body_docs)

    half_life_days = 7.0 if topic == "news" or time_range in {"day", "d", "week", "w"} else 45.0
    raw_scores: list[float] = []

    for idx, item in enumerate(filtered):
        base = 0.55 * body_bm25[idx] + 0.45 * title_bm25[idx]
        # Recency bonus
        recency = 0.0
        pub_dt = parse_published_date(item.get("published_date"))
        if pub_dt is not None:
            age_days = max(0.0, (ref - pub_dt).total_seconds() / 86400.0)
            recency = math.exp(-age_days / half_life_days)
        # Domain preference bonus
        dom = item.get("domain") or ""
        dom_boost = 0.35 if (inc and include_domains_mode == "prefer" and domain_matches(dom, inc)) else 0.0
        # Source engine reliability slight tie-breaker
        content_bonus = 0.15 if len(str(item.get("content") or "")) >= 120 else 0.0
        raw_scores.append(base + 0.4 * recency + dom_boost + content_bonus)

    max_raw = max(raw_scores) if raw_scores else 1.0
    scale = max(max_raw, 1.0)

    ranked: list[dict[str, Any]] = []
    for idx, item in enumerate(filtered):
        # Calibrate to (0.05 .. 0.99] via smooth sigmoid-like normalization
        norm = raw_scores[idx] / scale
        calibrated = round(min(0.99, max(0.05, 0.15 + 0.84 * (1.0 - math.exp(-2.2 * norm)))), 4)
        out = dict(item)
        out["score"] = calibrated
        ranked.append(out)

    ranked.sort(key=lambda r: (-r["score"], r.get("url", "")))
    return ranked


def synthesize_answer(
    query: str,
    results: list[dict[str, Any]],
    *,
    mode: str = "basic",
) -> str | None:
    """Synthesize a citation-grounded extractive answer directly from top results."""
    if not results:
        return None
    max_sentences = 5 if mode == "advanced" else 3
    sentence_pool: list[tuple[int, str]] = []

    for idx, item in enumerate(results[:6], start=1):
        snippet = str(item.get("content") or "").replace("[...]", " ")
        for sent in re.split(r"(?<=[.!?])\s+", snippet):
            s = re.sub(r"\s+", " ", sent).strip()
            if 35 <= len(s) <= 320:
                sentence_pool.append((idx, s))

    if not sentence_pool:
        top = results[0]
        title = str(top.get("title") or "").strip()
        content = str(top.get("content") or "").strip()[:240]
        return f"{title}: {content} [1]" if title and content else (content or title or None)

    texts = [s for _, s in sentence_pool]
    scores = bm25_scores(query, texts)
    ranked = sorted(range(len(sentence_pool)), key=lambda i: (-scores[i], sentence_pool[i][0]))

    chosen: list[str] = []
    used_sources: set[int] = set()
    for i in ranked:
        src_idx, sent = sentence_pool[i]
        # Encourage multi-source coverage
        if len(chosen) < max_sentences:
            if src_idx in used_sources and len(used_sources) < min(3, len(results)) and len(ranked) > max_sentences:
                continue
            chosen.append(f"{sent} [{src_idx}]")
            used_sources.add(src_idx)
        if len(chosen) >= max_sentences:
            break

    return " ".join(chosen) if chosen else None
