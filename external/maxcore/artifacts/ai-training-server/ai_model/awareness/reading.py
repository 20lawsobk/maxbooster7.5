"""What the posts of one awareness report are about, by counting.

The report holds posts of the eight configured platforms only. Its music,
advertising and culture sections are categories of analysis and not sources of
their own, so a section without rows is filled with the platform posts that
speak about it. Nothing here copies a sentence of a post into an answer: the
results are counts, hashtags, names of formats and tempos that posts state.
"""
from __future__ import annotations

from collections import Counter
import re
import statistics

from .platform_discovery import platform_of

# Checked in this order; a post belongs to the first section it speaks about.
_SECTIONS = (
    ("advertising", re.compile(
        r"\b(?:ads?|advert\w*|sponsor\w*|campaigns?|marketing|promo(?:tion|te|ted|ting)?|brand deals?|"
        r"call to action|click[- ]?through|conversions?|budget|target audience)\b", re.I)),
    ("music", re.compile(
        r"\b(?:songs?|singles?|albums?|ep|mixtape|tracks?|beats?|instrumentals?|producers?|vocals?|"
        r"bpm|remix|playlist|studio session|lyrics?|rappers?|singers?|dj|tour|concert)\b", re.I)),
    ("culture", re.compile(
        r"\b(?:trend(?:s|ing)?|viral|challenge|memes?|fashion|style|festival|community|scene|culture|"
        r"aesthetic|nostalgi\w*|generation|dance)\b", re.I)),
)
SECTION_SIZE = 3

_FORMATS = {
    "short vertical video": r"\b(?:reels?|shorts|short[- ]form|tiktoks?)\b",
    "behind the scenes": r"\b(?:behind the scenes|bts|making of|in the studio|studio session)\b",
    "live performance clip": r"\b(?:live (?:session|performance|set|version)|unplugged|acoustic version|on stage)\b",
    "before and after": r"\bbefore (?:and|&|/|vs\.?) after\b",
    "question to followers": r"\?\s*$|\b(?:what do you think|which one|comment below|tell me)\b",
    "countdown": r"\b(?:countdown|days? (?:left|to go)|pre-?save)\b",
    "duet or remix": r"\b(?:duet|stitch|open verse|remix)\b",
    "day in the life": r"\bday in (?:the|my) life\b",
    "tutorial": r"\b(?:tutorial|how (?:to|i)|tips?|step by step)\b",
    "lyric video": r"\blyrics? (?:video|clip)\b",
    "dance challenge": r"\b(?:dance|challenge|choreo\w*)\b",
    "cover art reveal": r"\b(?:cover art|artwork|cover reveal)\b",
}
_FORMATS = {name: re.compile(pattern, re.I) for name, pattern in _FORMATS.items()}

_GENRES = {
    "hip hop": r"hip[- ]?hop|\brap\b|boom ?bap", "trap": r"\btrap\b", "drill": r"\bdrill\b", "r&b": r"r\s?&\s?b|\brnb\b",
    "lo-fi": r"\blo-?fi\b", "house": r"\bhouse\b", "techno": r"\btechno\b", "afrobeats": r"afro ?beats?|\bafro\b",
    "pop": r"\bpop\b", "reggaeton": r"reggaeton|dembow", "synthwave": r"synth ?wave", "electronic": r"\b(?:edm|electronic)\b",
}
_GENRES = {name: re.compile(pattern, re.I) for name, pattern in _GENRES.items()}
_TEMPO = re.compile(r"(?<![\d.])(\d{2,3})(?:\.\d+)?\s*-?\s*bpm\b", re.I)
_HASHTAG = re.compile(r"(?<![\w&/])#([^\W\d_]\w{1,39})")


def platform_of_row(row) -> str:
    discovery = row.get("discovery") or {}
    return platform_of(discovery.get("platform_scope") or discovery.get("platform"))


def sections(domains: dict) -> dict:
    """Every section with its own rows, or with the platform posts that speak about it.

    A post stays in ``social`` as well only when no other section took it.
    """
    pool = list(domains.get("social") or [])
    empty = {name for name, _words in _SECTIONS if name in domains and not domains[name]}
    if not pool or not empty:
        return domains
    filled = {name: list(rows) for name, rows in domains.items()}
    left = []
    for row in pool:
        section = next((name for name, words in _SECTIONS if name in empty and words.search(row["text"])), None)
        if section and len(filled[section]) < SECTION_SIZE:
            filled[section].append(row)
        else:
            left.append(row)
    # The platform section never goes empty because the others took its posts.
    filled["social"] = left or pool[:1]
    return filled


def _rows(domains: dict, platforms=()) -> list:
    wanted = {platform_of(name) for name in platforms} - {""}
    rows = [row for part in domains.values() for row in part]
    own = [row for row in rows if platform_of_row(row) in wanted]
    return own if wanted and own else rows


def hashtags(domains: dict, platforms=(), limit: int = 8) -> list:
    """Hashtags of the platforms' posts, the ones that most posts carry first. A post counts once."""
    seen, spelled = Counter(), {}
    for row in _rows(domains, platforms):
        for tag in {t.lower(): t for t in _HASHTAG.findall(row["text"])}.values():
            seen[tag.lower()] += 1
            spelled.setdefault(tag.lower(), "#" + tag)
    return [spelled[tag] for tag, _count in sorted(seen.items(), key=lambda item: (-item[1], item[0]))[:limit]]


def formats(domains: dict, platforms=(), limit: int = 5) -> list:
    """Kinds of posts that come up in at least two posts, most common first."""
    seen = Counter()
    for row in _rows(domains, platforms):
        seen.update(name for name, words in _FORMATS.items() if words.search(row["text"]))
    return [name for name, count in sorted(seen.items(), key=lambda item: (-item[1], item[0])) if count >= 2][:limit]


def stated_tempos(domains: dict, genre: str = "", least: int = 3) -> dict:
    """The tempo that posts state for a genre ("trap type beat 140 bpm"), when enough of them do.

    This is what posters wrote and not a measurement, and the answer says so.
    """
    name = next((g for g, words in _GENRES.items() if words.search(genre or "")), "")
    found = []
    for row in _rows(domains):
        said = {int(n) for n in _TEMPO.findall(row["text"]) if 55 <= int(n) <= 200}
        if len(said) == 1 and (not name or _GENRES[name].search(row["text"])):
            found.append(said.pop())
    if len(found) < least or (genre and not name):
        return {}
    middle = float(statistics.median(found))
    return {"bpm": middle, "bpm_range": [min(found), max(found)], "source_genre": name or "all", "posts": len(found),
            "basis": "stated_in_posts"}
