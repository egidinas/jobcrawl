#!/usr/bin/env python3
"""
BITE career-site adapter (32 boards + 6 dvinci in the 5,936-board set).

BITE (`b-ite.com` family) powers employer-branded career sites
(`bewerbung.example.de`). Every site is served by the same BITE servers
(alpha ported in spirit from kalil0321/ats-scrapers `bite.py`, MIT,
Copyright (c) 2026 Kalil Bouzigues — re-expressed as original code; see
ATS_ALPHA_GAP_AUDIT.md):

  * the site lists its postings in its SITEMAP — `https://{host}/
    sitemap.xml.gz` — each at `/jobposting/{hash}` with a `lastmod`
    (kept as `source_updated_at`); the hash names the posting across
    BITE;
  * the sitemap names NO titles, so every posting page is read: its
    schema.org JSON-LD gives title, employer, places, dates and the
    description (shared `jsonld_fallback` extractor + mapper);
  * a posting page answering 404/410 is LEFT OUT (closed, counted) —
    the sitemap is the open-set authority; a page that does not answer
    at all FAILS the read (the retry path raises; never a partial board);
  * OPEN APPLICATIONS ("Initiativbewerbung" and friends) are published
    like a job but offer none — left out (counted), never emitted as a
    vacancy;
  * the apply form is linked, never read (robots.txt disallows it).

Simplifications vs. the alpha (documented): no `known`-cache lastmod skip
(incremental_state.py owns change detection upstream), no cross-host
pacer (probe_verify owns pacing), and the redirect-to-own-host check is
[VERIFY] at the transport layer.

Routing: employer-branded hosts — `detect()` is False by design;
provider-specified (`--provider bite --url https://bewerbung.example.de`).

Live: `python3 adapters/live_runner.py --provider bite --url https://bewerbung.example.de --limit N --live`.
"""

from __future__ import annotations

import gzip
import re
import xml.etree.ElementTree as ElementTree
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

SITEMAP_GZ = "https://{host}/sitemap.xml.gz"
SITEMAP_PLAIN = "https://{host}/sitemap.xml"   # [VERIFY] fallback shape
POSTING_PATH = "/jobposting/"
DEFAULT_GAP_S = 3.0
MAX_PAGES = 2_000

# Open applications (published like a job, offering none) — the alpha's
# marker family, trimmed to the languages our board set covers.
_OPEN_APPLICATION = re.compile(
    r"\binitiativ(?:e|-)?\s*-?\s*bewerb|\binitiativstelle\b|^\s*initiativ\s*[($]"
    r"|\bspontanbewerbung\b|\bopen application\b|\bunsolicited application\b",
    re.IGNORECASE,
)


class BiteError(RuntimeError):
    """A BITE site could not be read."""


def _local(tag: Any) -> str:
    return tag.split("}")[-1].lower() if isinstance(tag, str) else ""


def _parse_sitemap(raw: bytes) -> List[Tuple[str, Optional[str]]]:
    """[(loc, lastmod)] from a (possibly gzipped) sitemap document."""
    text: Optional[str] = None
    try:
        text = gzip.decompress(raw).decode("utf-8", errors="replace")
    except (OSError, gzip.BadGzipFile):
        text = raw.decode("utf-8", errors="replace")  # plain XML fallback
    try:
        root = ElementTree.fromstring(text)
    except ElementTree.ParseError:
        raise BiteError("sitemap is not parseable XML")
    out: List[Tuple[str, Optional[str]]] = []
    for url_el in root.iter():
        if _local(url_el.tag) != "url":
            continue
        loc = lastmod = None
        for child in url_el:
            name = _local(child.tag)
            if name == "loc" and child.text and child.text.strip():
                loc = child.text.strip()
            elif name == "lastmod" and child.text and child.text.strip():
                lastmod = child.text.strip()
        if loc:
            out.append((loc, lastmod))
    return out


def is_open_application(title: str, url: str) -> bool:
    hay = f"{title or ''} {url or ''}"
    return bool(_OPEN_APPLICATION.search(hay))


@register
class BiteAdapter(BoardAdapter):
    provider_name = "bite"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        # Employer-branded hosts: no reliable URL pattern (by design).
        return False

    @staticmethod
    def _resolve_host(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise BiteError("empty bite slug")
        if not s.lower().startswith("http"):
            s = f"https://{s}"
        parsed = urlparse(s)
        if not parsed.netloc:
            raise BiteError(f"not a usable BITE site URL: {slug!r}")
        return f"{parsed.scheme}://{parsed.netloc}"

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,  # the sitemap names no titles: pages ARE the read
        max_pages: int = MAX_PAGES,
    ) -> List[JobRecord]:
        from .jsonld_fallback import extract_job_postings, job_posting_to_record

        host = self._resolve_host(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"host": host, "pages": 0, "urls_found": 0, "items": 0,
                           "closed_skipped": 0, "open_application_skipped": 0,
                           "list_truncated": False, "errors": []}

        # --- sitemap discovery (.gz primary, plain fallback) --------------------
        entries: List[Tuple[str, Optional[str]]] = []
        for tmpl in (SITEMAP_GZ, SITEMAP_PLAIN):
            url = tmpl.format(host=host)
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status == 200:
                entries = _parse_sitemap(raw_bytes)
                self.last_board["sitemap"] = url
                break
            if status == 404:
                continue
            raise BiteError(f"BITE {host}: sitemap HTTP {status} at {url}")
        if not entries:
            raise BiteError(
                f"BITE {host}: no readable sitemap (neither .xml.gz nor .xml)")

        posting_urls: List[Tuple[str, Optional[str]]] = []
        for loc, lastmod in entries:
            parsed = urlparse(loc)
            if not parsed.netloc:
                continue
            path = parsed.path or "/"
            if not path.startswith(POSTING_PATH):
                continue
            posting_urls.append((loc, lastmod))
        self.last_board["urls_found"] = len(posting_urls)

        # --- read posting pages --------------------------------------------------
        records: List[JobRecord] = []
        seen: set = set()
        for url, lastmod in posting_urls:
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            if url in seen:
                continue
            seen.add(url)
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status in (404, 410):
                # Closed posting: left out, counted (the sitemap is the
                # open-set authority; a stale entry is not a vacancy).
                self.last_board["closed_skipped"] += 1
                continue
            if status != 200:
                # A page that answers with an error fails the read — but a
                # transient 5xx already went through the retry path; here we
                # record and continue so one bad page cannot erase the board.
                self.last_board["errors"].append(f"posting page HTTP {status}: {url}")
                continue
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if not postings:
                # No readable posting data: left out (the alpha's rule).
                self.last_board["errors"].append(f"no readable JobPosting data: {url}")
                continue
            posting, raw_block = postings[0]
            title = posting.get("title") if isinstance(posting.get("title"), str) else ""
            if is_open_application(title, url):
                self.last_board["open_application_skipped"] += 1
                continue
            rec = job_posting_to_record(posting, raw_block, source_url=url,
                                        provider="bite")
            if rec is None:
                continue
            rec.ats_type = "bite"
            if lastmod:
                rec.source_updated_at = lastmod
            records.append(rec)

        self.last_board["items"] = len(records)
        return records


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="bite", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())