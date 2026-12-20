"""SSRF-safe HTML extraction, Markdown conversion, metadata parsing, and chunking."""

from __future__ import annotations

import html
import json
import re
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from ai_model.native_analysis.safe_http import SafeHTTPError, fetch_bytes

_TRACKING_PARAMS = frozenset({
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "utm_id", "utm_name", "fbclid", "gclid", "dclid", "msclkid", "mc_cid",
    "mc_eid", "ref", "ref_src", "ref_url", "spm", "igshid", "si", "feature",
})

_SKIP_TAGS = frozenset({
    "script", "style", "noscript", "svg", "iframe", "canvas", "template",
    "nav", "footer", "aside", "form", "button", "select",
})

_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
    "meta", "param", "source", "track", "wbr",
})

_BLOCK_TAGS = frozenset({
    "p", "div", "article", "section", "main", "blockquote", "pre", "tr", "hr",
    "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "figcaption",
})

_HEADING_PREFIX = {
    "h1": "# ", "h2": "## ", "h3": "### ",
    "h4": "#### ", "h5": "##### ", "h6": "###### ",
}

_DATE_META_KEYS = frozenset({
    "article:published_time", "og:published_time", "pubdate", "publishdate",
    "date", "dc.date", "dc.date.issued", "dcterms.created", "parsely-pub-date",
    "sailthru.date", "citation_publication_date", "datepublished",
    "article:modified_time", "og:updated_time",
})

_ALLOWED_EXTRACT_TYPES = (
    "text/html",
    "application/xhtml+xml",
    "text/plain",
    "text/markdown",
    "application/json",
    "application/xml",
    "text/xml",
)


@dataclass
class ExtractedDocument:
    url: str
    canonical_url: str
    title: str
    description: str
    markdown: str
    text: str
    published_date: str | None = None
    favicon: str | None = None
    images: list[str] = field(default_factory=list)
    links: list[str] = field(default_factory=list)
    content_type: str = "text/html"


def canonicalize_url(raw_url: str) -> str:
    """Normalize scheme/host, strip tracking params and fragments for dedup."""
    raw = str(raw_url or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    if parts.scheme.lower() not in {"http", "https"} or not parts.hostname:
        return raw
    scheme = parts.scheme.lower()
    host = parts.hostname.rstrip(".").lower()
    if host.startswith("www.") and len(host) > 4:
        host = host[4:]
    port = parts.port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    netloc = f"{host}:{port}" if port else host
    path = re.sub(r"/{2,}", "/", parts.path or "/")
    if len(path) > 1 and path.endswith("/"):
        path = path[:-1]
    filtered_q = [
        (k, v)
        for k, v in parse_qsl(parts.query, keep_blank_values=False)
        if k.lower() not in _TRACKING_PARAMS
    ]
    filtered_q.sort()
    query = urlencode(filtered_q, doseq=True)
    return urlunsplit((scheme, netloc, path, query, ""))


def extract_domain(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").rstrip(".").lower()
        return host[4:] if host.startswith("www.") and len(host) > 4 else host
    except ValueError:
        return ""


class _StructuredHTMLParser(HTMLParser):
    """Lightweight stdlib HTML-to-Markdown & metadata extractor."""

    def __init__(self, base_url: str, *, as_markdown: bool = True) -> None:
        super().__init__(convert_charrefs=True)
        self.base_url = base_url
        self.as_markdown = as_markdown
        self.title_parts: list[str] = []
        self.description = ""
        self.published_date: str | None = None
        self.canonical_url: str | None = None
        self.favicon: str | None = None
        self.images: list[str] = []
        self.links: list[str] = []
        self._in_title = False
        self._in_jsonld = False
        self._jsonld_chunks: list[str] = []
        self._skip_depth = 0
        self._out: list[str] = []
        self._link_href: str | None = None
        self._link_text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}

        if t == "script":
            if attr_map.get("type", "").lower() == "application/ld+json":
                self._in_jsonld = True
                self._jsonld_chunks = []
            self._skip_depth += 1
            return

        if t in _SKIP_TAGS:
            self._skip_depth += 1
            return

        if t == "title" and self._skip_depth == 0:
            self._in_title = True
            return

        if t == "meta":
            key = (attr_map.get("property") or attr_map.get("name") or attr_map.get("itemprop") or "").lower()
            content = attr_map.get("content", "")
            if key in {"description", "og:description", "twitter:description"} and content and not self.description:
                self.description = content
            elif key in _DATE_META_KEYS and content and not self.published_date:
                self.published_date = content
            elif key in {"og:image", "twitter:image"} and content:
                resolved = _resolve_http_url(self.base_url, content)
                if resolved and resolved not in self.images:
                    self.images.append(resolved)
            return

        if t == "link":
            rel = attr_map.get("rel", "").lower()
            href = attr_map.get("href", "")
            if "canonical" in rel and href and not self.canonical_url:
                self.canonical_url = _resolve_http_url(self.base_url, href)
            elif "icon" in rel and href and not self.favicon:
                self.favicon = _resolve_http_url(self.base_url, href)
            return

        if t == "time" and not self.published_date:
            dt = attr_map.get("datetime", "")
            if dt:
                self.published_date = dt

        if self._skip_depth > 0:
            return

        if t == "img":
            src = attr_map.get("src") or attr_map.get("data-src") or ""
            resolved = _resolve_http_url(self.base_url, src)
            if resolved and resolved not in self.images and len(self.images) < 20:
                self.images.append(resolved)
            return

        if t == "a":
            href = attr_map.get("href", "")
            resolved = _resolve_http_url(self.base_url, href)
            if resolved:
                if resolved not in self.links and len(self.links) < 250:
                    self.links.append(resolved)
                if self.as_markdown:
                    self._link_href = resolved
                    self._link_text = []
            return

        if t == "br":
            self._out.append("\n")
        elif t in _HEADING_PREFIX:
            self._out.append("\n\n" + (_HEADING_PREFIX[t] if self.as_markdown else ""))
        elif t == "li":
            self._out.append("\n- " if self.as_markdown else "\n• ")
        elif t in _BLOCK_TAGS:
            self._out.append("\n\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "script":
            if self._in_jsonld:
                self._extract_jsonld_date("".join(self._jsonld_chunks))
                self._in_jsonld = False
                self._jsonld_chunks = []
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return

        if t in _SKIP_TAGS:
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return

        if t == "title":
            self._in_title = False
            return

        if self._skip_depth > 0:
            return

        if t == "a" and self._link_href is not None:
            label = _collapse_ws(" ".join(self._link_text))
            if label:
                self._out.append(f"[{label}]({self._link_href})" if self.as_markdown else label)
            self._link_href = None
            self._link_text = []
            return

        if t in _BLOCK_TAGS:
            self._out.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_jsonld:
            self._jsonld_chunks.append(data)
            return
        if self._in_title:
            self.title_parts.append(data)
            return
        if self._skip_depth > 0:
            return
        if self._link_href is not None:
            self._link_text.append(data)
        else:
            self._out.append(data)

    def _extract_jsonld_date(self, raw: str) -> None:
        if self.published_date:
            return
        try:
            doc = json.loads(raw)
        except Exception:
            return
        stack = [doc]
        while stack:
            cur = stack.pop()
            if isinstance(cur, dict):
                for key in ("datePublished", "dateCreated", "uploadDate", "dateModified"):
                    val = cur.get(key)
                    if isinstance(val, str) and val.strip():
                        self.published_date = val.strip()
                        return
                for v in cur.values():
                    if isinstance(v, (dict, list)):
                        stack.append(v)
            elif isinstance(cur, list):
                for item in cur:
                    if isinstance(item, (dict, list)):
                        stack.append(item)


def _resolve_http_url(base_url: str, candidate: str) -> str | None:
    if not candidate:
        return None
    low = candidate.strip().lower()
    if low.startswith(("javascript:", "mailto:", "tel:", "data:", "#")):
        return None
    try:
        joined = urljoin(base_url, candidate.strip())
        parsed = urlsplit(joined)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            return None
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))
    except ValueError:
        return None


def _collapse_ws(text: str) -> str:
    return re.sub(r"[ \t]+", " ", text).strip()


def _clean_document_text(raw: str) -> str:
    lines = []
    for line in raw.splitlines():
        cleaned = re.sub(r"[ \t]+", " ", line).strip()
        lines.append(cleaned)
    joined = "\n".join(lines)
    joined = re.sub(r"\n{3,}", "\n\n", joined)
    return joined.strip()


def _strip_markdown_links(md: str) -> str:
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", md)
    text = re.sub(r"^#{1,6}\s+", "", text, flags=re.MULTILINE)
    return text.strip()


def extract_html(raw_html: str, url: str) -> ExtractedDocument:
    """Parse HTML into clean Markdown, plain text, metadata, images, and links."""
    parser = _StructuredHTMLParser(url, as_markdown=True)
    try:
        parser.feed(raw_html)
        parser.close()
    except Exception:
        pass
    markdown = _clean_document_text("".join(parser._out))
    text = _strip_markdown_links(markdown)
    title = _collapse_ws(html.unescape("".join(parser.title_parts)))
    description = _collapse_ws(html.unescape(parser.description))
    canonical = parser.canonical_url or url
    favicon = parser.favicon
    if not favicon:
        parts = urlsplit(url)
        if parts.scheme in {"http", "https"} and parts.netloc:
            favicon = f"{parts.scheme}://{parts.netloc}/favicon.ico"
    return ExtractedDocument(
        url=url,
        canonical_url=canonicalize_url(canonical) or canonicalize_url(url),
        title=title,
        description=description,
        markdown=markdown,
        text=text,
        published_date=parser.published_date,
        favicon=favicon,
        images=parser.images,
        links=parser.links,
        content_type="text/html",
    )


def fetch_and_extract(
    url: str,
    *,
    timeout: float = 10.0,
    max_bytes: int = 1_500_000,
) -> ExtractedDocument:
    """SSRF-safe fetch + HTML/text extraction via MaxCore's safe_http client."""
    raw_bytes, meta = fetch_bytes(
        url,
        max_bytes=max_bytes,
        allowed_content_types=_ALLOWED_EXTRACT_TYPES,
        deadline_seconds=max(1.0, min(float(timeout), 60.0)),
        max_redirects=4,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; MaxCoreSearch/1.0; +https://maxbooster.replit.app)",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    decoded = raw_bytes.decode("utf-8", errors="replace")
    ctype = (meta.content_type or "text/html").lower()
    if "html" in ctype or "xhtml" in ctype:
        doc = extract_html(decoded, meta.final_url)
        doc.content_type = ctype
        return doc
    cleaned = _clean_document_text(decoded)
    return ExtractedDocument(
        url=meta.final_url,
        canonical_url=canonicalize_url(meta.final_url),
        title="",
        description=cleaned[:280],
        markdown=cleaned,
        text=cleaned,
        published_date=None,
        favicon=None,
        images=[],
        links=[],
        content_type=ctype,
    )


def chunk_text(
    text: str,
    *,
    chunk_size: int = 480,
    overlap: int = 60,
    max_chunks: int = 40,
) -> list[str]:
    """Split extracted content into coherent paragraph/sentence-aligned chunks."""
    cleaned = _clean_document_text(text)
    if not cleaned:
        return []
    if len(cleaned) <= chunk_size:
        return [cleaned]

    paragraphs = [p.strip() for p in re.split(r"\n{2,}", cleaned) if p.strip()]
    chunks: list[str] = []
    current = ""

    for para in paragraphs:
        if len(chunks) >= max_chunks:
            break
        if len(para) > chunk_size:
            sentences = re.split(r"(?<=[.!?])\s+", para)
            for sent in sentences:
                sent = sent.strip()
                if not sent:
                    continue
                if current and len(current) + 1 + len(sent) > chunk_size:
                    chunks.append(current.strip())
                    if len(chunks) >= max_chunks:
                        break
                    tail = current[-overlap:].strip() if overlap > 0 else ""
                    current = (tail + " " + sent).strip() if tail else sent
                else:
                    current = (current + " " + sent).strip() if current else sent
        else:
            if current and len(current) + 2 + len(para) > chunk_size:
                chunks.append(current.strip())
                if len(chunks) >= max_chunks:
                    break
                tail = current[-overlap:].strip() if overlap > 0 else ""
                current = (tail + "\n\n" + para).strip() if tail else para
            else:
                current = (current + "\n\n" + para).strip() if current else para

    if current.strip() and len(chunks) < max_chunks:
        chunks.append(current.strip())
    return chunks


__all__ = [
    "ExtractedDocument",
    "SafeHTTPError",
    "canonicalize_url",
    "chunk_text",
    "extract_domain",
    "extract_html",
    "fetch_and_extract",
]
