#!/usr/bin/env python3
"""
career_site sitemap + JSON-LD walker — employer-branded career sites.

Covers the `career_site:` carrier family (e.g. Rheinmetall, 1,378 jobs in the
527 net-new core-scope set): sites that list their job pages in a sitemap,
each page carrying a Schema.org JobPosting JSON-LD block. The pattern is
informed by kalil0321/ats-scrapers `career_site.py` (MIT, Copyright (c) 2026
Kalil Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

  * a site is given by the ADDRESS PREFIX of its job pages
    (`https://careers.example.com/en/job/`); every sitemap-listed page under
    that prefix is a posting (its path is the posting's id);
  * `/sitemap.xml` of the prefix's host when no sitemap is given; a sitemap
    INDEX is followed one level down (children on its own host or the
    prefix's host);
  * pages listing addresses on a www./non-www. variant redirect to the
    prefix's host — they are read AT the prefix's host;
  * a posting whose `validThrough` day has PASSED is left out (counted);
  * an OPEN APPLICATION ("Initiativbewerbung" / "open application" /
    "general application" / "spontaneous application") offers no job — left
    out (counted), never emitted as a vacancy.

Extraction reuses the shared `jsonld_fallback` extractor + mapper, so records
carry `ats_type="career_site"`, byte-for-byte `raw` (the exact script block),
explicit-only `is_remote` (TELECOMMUTE), placeholder-filtered requisitions,
and everything `job_posting_to_record` maps (salary, employmentType,
datePosted/validThrough, hiringOrganization, jobLocation -> location/
country_iso/region).

GENERALIZATION (inherited + two lightweight posting-page fallbacks):
  * the shared extractor now also finds JobPosting nodes inside EMBEDDED SPA
    STATE BLOBS (`__NEXT_DATA__`, `__NUXT__`, `__INITIAL_STATE__`,
    `window.__appData`), DOUBLE/TRIPLE-ENCODED JSON strings, and `@graph`
    arrays — so career_site benefits automatically;
  * a posting page that serves an RSS/ATOM FEED is read as a feed
    (`extract_feed_job_records`);
  * a WRAPPER page with no JSON-LD but an embedded ATS IFRAME routes the
    iframe src back through `get_scraper_for_url` (ONE level; never
    re-routes to career_site, so no loop). Board-wide iframe duplication is
    left to the upstream dedup pass.
  * every emitted path (JSON-LD, feed, iframe) is held to the same
    open-application + validThrough-expired filters (`_passes_filters`).

Routing note: the prefix is site-specific — there is no reliable URL pattern,
so `detect()` is False by design and the adapter is provider-specified
(`--provider career_site --url <prefix>`). `get_scraper_for_url` still routes
individual unknown-carrier URLs to the per-page JSON-LD fallback.

Robots/pacing: the caller's policy layer reads robots.txt and paces hosts
upstream (AGENTS.md); this adapter only rate-limits its own requests.

[VERIFY] markers flag the open-application keyword list + sitemap child-host
rules for one live read each.

Live: `python3 adapters/live_runner.py --provider career_site --url https://careers.example.com/en/job/ --limit 50 --live`.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ElementTree
from datetime import datetime, timezone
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

DEFAULT_GAP_S = 3.0
MAX_PAGES = 2_000           # runaway guard on posting pages
MAX_SITEMAP_CHILDREN = 50   # one index level, bounded

# Open-application markers (no specific role offered) [VERIFY against live DE sites].
_OPEN_APPLICATION_MARKERS = (
    "initiativbewerbung",
    "open application",
    "general application",
    "spontaneous application",
    "offene aussenden",  # rare; kept tight on purpose
)


class CareerSiteError(RuntimeError):
    """A career-site sitemap could not be read."""


def _local(tag: Any) -> str:
    return tag.split("}")[-1].lower() if isinstance(tag, str) else ""


def _parse_sitemap(xml_text: str) -> Tuple[bool, List[str]]:
    """(is_index, locs) from a sitemap document (namespace-tolerant)."""
    try:
        root = ElementTree.fromstring(xml_text)
    except ElementTree.ParseError:
        raise CareerSiteError("sitemap is not parseable XML")
    is_index = _local(root.tag) == "sitemapindex"
    locs: List[str] = []
    for el in root.iter():
        if _local(el.tag) == "loc" and el.text and el.text.strip():
            locs.append(el.text.strip())
    return is_index, locs


def _same_site(host_a: str, host_b: str) -> bool:
    a = (host_a or "").lower().removeprefix("www.")
    b = (host_b or "").lower().removeprefix("www.")
    return a == b or a.endswith("." + b) or b.endswith("." + a)


def is_open_application(title: str, url: str) -> bool:
    """Tight open-application detection (never emits a no-role page as a vacancy)."""
    hay = f"{title or ''} {url or ''}".lower()
    return any(marker in hay for marker in _OPEN_APPLICATION_MARKERS)


def _passes_filters(rec: Any, page_url: str) -> bool:
    """Open-application + expired filters applied to ANY emitted record
    (JSON-LD, feed, or embedded-iframe delegate), so every path is held to
    the same doctrine."""
    title = rec.title if isinstance(getattr(rec, "title", None), str) else ""
    if is_open_application(title, getattr(rec, "url", "") or page_url):
        return False
    if valid_through_expired(getattr(rec, "application_deadline", None)):
        return False
    return True


def valid_through_expired(application_deadline: Optional[str],
                          now: Optional[datetime] = None) -> bool:
    """True when a validThrough/application_deadline day has passed."""
    if not application_deadline:
        return False
    v = str(application_deadline).strip()
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        return False  # unparseable deadline is NOT an expiry signal
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc) < (now or datetime.now(timezone.utc))



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "@context", "@type", "@id", "@graph", "title", "description", "datePosted",
    "validThrough", "employmentType", "hiringOrganization", "jobLocation",
    "identifier", "url", "directApply", "applicantLocationRequirements",
    "experienceRequirements", "educationRequirements", "qualifications",
    "responsibilities", "skills", "industry", "occupationalCategory",
    "salary", "baseSalary", "incentiveCompensation", "jobBenefits",
    "workHours", "totalJobOpenings", "name", "image", "logo",
}

@register
class CareerSiteAdapter(BoardAdapter):
    provider_name = "career_site"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        # Prefix-driven: no reliable general URL pattern (by design).
        return False

    @staticmethod
    def _parse_slug(slug: str) -> Tuple[str, str, Optional[str]]:
        """(prefix_url, prefix_host, sitemap_url_or_None). Slug: prefix[|sitemap]."""
        s = (slug or "").strip()
        sitemap = None
        if "|" in s:
            s, _, sitemap = s.partition("|")
            sitemap = sitemap.strip() or None
        if not s.lower().startswith("http"):
            raise CareerSiteError(f"career_site slug must be a job-page URL prefix: {slug!r}")
        parsed = urlparse(s)
        if not parsed.netloc:
            raise CareerSiteError(f"career_site slug has no host: {slug!r}")
        prefix_host = f"{parsed.scheme}://{parsed.netloc}"
        return s.rstrip("/") + "/", prefix_host, sitemap

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        max_pages: int = MAX_PAGES,
    ) -> List[JobRecord]:
        """Walk the sitemap, read each posting page, filter + map via JSON-LD.

        Posting pages inherit the generalized extractor (SPA state blobs,
        double-encoded JSON, @graph); two lightweight fallbacks cover the
        pages that serve something else: an RSS/Atom FEED page, or a WRAPPER
        page whose job lives in an embedded ATS IFRAME (routed back through
        get_scraper_for_url, one level).
        """
        from .jsonld_fallback import (
            extract_job_postings, job_posting_to_record,
            _looks_like_feed, extract_feed_job_records,
            route_via_embedded_iframes, JsonLdFallbackAdapter,
        )

        prefix, prefix_host, sitemap_url = self._parse_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"prefix": prefix, "sitemap": sitemap_url or f"{prefix_host}/sitemap.xml",
                           "children": 0, "urls_found": 0, "expired_skipped": 0,
                           "open_application_skipped": 0, "pages_read": 0,
                           "items": 0, "list_truncated": False, "errors": []}

        # --- sitemap discovery (one index level) --------------------------------
        locs = self._sitemap_locs(self.last_board["sitemap"], prefix_host,
                                  rl, transport, retry, limiter)
        # Keep only pages under the prefix (www variants resolve to prefix host).
        prefix_path = urlparse(prefix).path
        posting_urls: List[str] = []
        for loc in locs:
            parsed = urlparse(loc)
            if not parsed.netloc:
                continue
            if not _same_site(parsed.netloc, urlparse(prefix_host).netloc):
                continue
            path = parsed.path or "/"
            if not path.startswith(prefix_path):
                continue
            # Read at the PREFIX's host (variants redirect there).
            posting_urls.append(f"{prefix_host}{path}"
                                + (f"?{parsed.query}" if parsed.query else ""))
        # De-dup, stable order.
        seen_u: set = set()
        posting_urls = [u for u in posting_urls if not (u in seen_u or seen_u.add(u))]
        self.last_board["urls_found"] = len(posting_urls)

        # --- read pages -----------------------------------------------------------
        records: List[JobRecord] = []
        for url in posting_urls:
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages_read"] += 1
            if status != 200:
                continue  # unreachable/removed page: counted by absence, not fatal
            text = raw_bytes.decode("utf-8", errors="replace")

            # (a) RSS/Atom feed page: the site lists via a feed, not HTML.
            if _looks_like_feed(text):
                for rec in extract_feed_job_records(text, source_url=url,
                                                    provider="career_site"):
                    if _passes_filters(rec, url):
                        records.append(rec)
                        if limit is not None and len(records) >= limit:
                            break
                continue

            postings = extract_job_postings(text)
            if postings:
                posting, raw_block = postings[0]
                title = posting.get("title") if isinstance(posting.get("title"), str) else ""
                if is_open_application(title, url):
                    self.last_board["open_application_skipped"] += 1
                    continue
                rec = job_posting_to_record(posting, raw_block, source_url=url,
                                            provider="career_site")
                if rec is None:
                    continue
                if valid_through_expired(rec.application_deadline):
                    self.last_board["expired_skipped"] += 1
                    continue
                records.append(rec)
                continue

            # (b) Embedded ATS iframe wrapper page: a page with NO JSON-LD but
            #     an ATS widget iframe routes the iframe src back through
            #     get_scraper_for_url (ONE level; never re-routes to
            #     career_site). Board-wide duplication is left to dedup.
            route = route_via_embedded_iframes(text)
            if route is not None:
                cls, src, provider, reason = route
                self.last_board["iframe_delegated"] = \
                    self.last_board.get("iframe_delegated", 0) + 1
                delegated = JsonLdFallbackAdapter._delegate(
                    cls, src, limit=None, transport=transport, retry=retry,
                    limiter=limiter, rate_limiter=rl)
                for rec in delegated:
                    if _passes_filters(rec, src):
                        records.append(rec)
                        if limit is not None and len(records) >= limit:
                            break

        self.last_board["items"] = len(records)
        return records

    def _sitemap_locs(self, sitemap_url: str, prefix_host: str, rl: MinGapRateLimiter,
                      transport, retry, limiter) -> List[str]:
        """locs of a sitemap, following ONE index level (children on the
        index's host or the prefix's host)."""
        rl.wait()
        status, raw_bytes, _ = _run_fetch(sitemap_url, transport, retry, limiter)
        self.last_board["pages_read"] += 1
        if status != 200:
            self.last_board["errors"].append(f"sitemap HTTP {status}: {sitemap_url}")
            return []
        is_index, locs = _parse_sitemap(raw_bytes.decode("utf-8", errors="replace"))
        if not is_index:
            return locs
        children: List[str] = []
        for child in locs[:MAX_SITEMAP_CHILDREN]:
            parsed = urlparse(child)
            if not parsed.netloc:
                continue
            if _same_site(parsed.netloc, urlparse(sitemap_url).netloc) or \
               _same_site(parsed.netloc, urlparse(prefix_host).netloc):
                children.append(child)
        out: List[str] = []
        for child in children:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(child, transport, retry, limiter)
            self.last_board["pages_read"] += 1
            self.last_board["children"] += 1
            if status != 200:
                continue
            try:
                _is_idx, child_locs = _parse_sitemap(raw_bytes.decode("utf-8", errors="replace"))
            except CareerSiteError:
                continue
            out.extend(child_locs)
        return out


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="career_site", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())