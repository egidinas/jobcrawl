#!/usr/bin/env python3
"""
Varbi employer board adapter (170 boards in the 5,936-board set — the
largest single long-tail gap).

Varbi powers employer-specific `{tenant}.varbi.com` boards. The public RSS
feed provides COMPLETE descriptions in one request; the detail pages add
location, employment terms, requisitions and application dates without
credentials (alpha ported in spirit from kalil0321/ats-scrapers `varbi.py`,
MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as original code;
see ATS_ALPHA_GAP_AUDIT.md):

    Feed:   GET https://{tenant}.varbi.com/what:rssfeed/
    Job:    https://{tenant}.varbi.com/{locale}/what:job/jobID:{id}/

Feed doctrines (the alpha's, kept):
  * XXE guard: a feed containing a DOCTYPE/ENTITY declaration is REJECTED
    (never parsed);
  * a non-200 feed is terminal (never read as an empty board);
  * HOST ALLOWLIST: a job link is accepted only when it is https, on the
    tenant host (or the jobsite the channel description names as the real
    job site — a renamed employer keeps its old tenant host as an alias and
    Varbi caches one feed for both), carries NO query/fragment, and its path
    matches `what:job/jobID:{id}`; anything else is an error (a changed page
    must not slip through);
  * NON-VACANCY titles are LEFT OUT (scholarships, intresseanmälan,
    spontanansökan, general/open application, expression of interest,
    open sollicitatie, uopfordret ansøgning, ...): listed like a job but
    offering none;
  * the feed channel title may carry a "New jobs at {Company}" prefix — the
    company is read from it when present, else the tenant label is used.

`ats_id` is namespaced `{tenant}:{job_id}` (Varbi job ids are only unique
within a tenant). `pubDate` -> `posted_at`; the feed description is stored
as-is (complete). Detail enrichment is BEST-EFFORT (a 404/410 detail keeps
the feed row — the feed is the open-set authority; the row is never dropped).

Routing: `detect()` matches `*.varbi.com` tenant hosts; provider-specified
for the rest (`--provider varbi --slug <tenant>`).

[VERIFY] markers flag the detail-enrichment field shapes for one live read.

Live: `python3 adapters/live_runner.py --provider varbi --slug <tenant> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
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

FEED_PATH = "/what:rssfeed/"
DEFAULT_GAP_S = 3.0

# A job URL: optional 2-letter locale, then what:job/jobID:{digits}.
_JOB_PATH = re.compile(r"^/(?:[a-z]{2}/)?what:job/jobID:(\d+)/?$")
# The jobsite a channel description names as the real job site (alias host).
_JOBSITE = re.compile(r"\bhttps://([a-z0-9-]+\.varbi\.com)/(?:[a-z]{2}/)?$", re.I)
# Non-vacancy titles (listed like a job, offering none) — left out.
_NON_VACANCY_TITLE = re.compile(
    r"\((?:scholarship|stipendium)\)"
    r"|^(?:intresseanm[äa]lan|spontanans[öo]kan|general application|open application"
    r"|expression of interest|open sollicitatie|spontane sollicitatie"
    r"|uopfordret ans[øo]gning|spontanans[øo]gning)\b",
    re.IGNORECASE,
)
# "New jobs at {Company}" / "Lediga jobb på {Company}" / ... -> company.
_COMPANY_PREFIX = re.compile(
    r"^(?:New jobs (?:at|on|for)|New vacancies (?:at|for)|Lediga jobb (?:på|hos)"
    r"|Jobs? bei|Offene Stellen (?:bei|für)|Vacantes en|Posti (?:lavoro )?aperti (?:presso|aperti )?)\s+",
    re.IGNORECASE,
)
_XXE_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
# Raw <item>...</item> blocks (byte-for-byte `raw` per record, doc order).
_ITEM_RE = re.compile(r"<item\b[\s\S]*?</item>", re.IGNORECASE)


class VarbiError(RuntimeError):
    """A Varbi board could not be read."""


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


@register
class VarbiAdapter(BoardAdapter):
    provider_name = "varbi"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        try:
            host = (urlparse(url).hostname or "").lower()
        except ValueError:
            return False
        return host == "varbi.com" or host.endswith(".varbi.com")

    @staticmethod
    def _resolve(slug: str) -> Tuple[str, str]:
        """(tenant_host, company_name_or_None) from a slug or board URL."""
        s = (slug or "").strip()
        if not s:
            raise VarbiError("empty varbi slug")
        company: Optional[str] = None
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            host = (parsed.hostname or "").lower()
            if not (host == "varbi.com" or host.endswith(".varbi.com")):
                raise VarbiError(f"not a Varbi URL: {slug!r}")
            s = host
        if "/" in s or not s:
            raise VarbiError(f"varbi slug must be a tenant host: {slug!r}")
        # tenant label = the subdomain before .varbi.com (or the host itself).
        label = s[:-len(".varbi.com")] if s.endswith(".varbi.com") else s
        if "." in label:
            raise VarbiError(f"varbi slug must be a single tenant: {slug!r}")
        return s, company

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        host, company_explicit = self._resolve(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        feed_url = f"https://{host}{FEED_PATH}"
        self.last_board = {"host": host, "feed": feed_url, "pages": 0, "items": 0,
                           "empty_board": False, "non_vacancy_skipped": 0,
                           "details_read": 0, "errors": []}

        rl.wait()
        status, raw_bytes, _ = _run_fetch(feed_url, transport, retry, limiter)
        self.last_board["pages"] += 1
        if status != 200:
            raise VarbiError(f"Varbi feed returned {status} for {feed_url}")
        feed_text = raw_bytes.decode("utf-8", errors="replace")
        if _XXE_RE.search(feed_text):
            raise VarbiError("Varbi feed contains an unsupported XML declaration (XXE guard)")

        try:
            root = ElementTree.fromstring(raw_bytes)
        except ElementTree.ParseError:
            raise VarbiError("Varbi returned malformed RSS")
        channel = root.find("channel") if root.tag == "rss" else None
        if channel is None:
            raise VarbiError("Varbi returned an unrecognized RSS feed")

        # Company: explicit > "New jobs at {Company}" heading > tenant label.
        heading = _text(channel.findtext("title"))
        company = company_explicit
        if not company:
            m = _COMPANY_PREFIX.match(heading)
            company = _text(heading[m.end():]) if m else _text(heading)
        if not company:
            company = host[:-len(".varbi.com")] if host.endswith(".varbi.com") else host

        # Host allowlist: the tenant host + the jobsite the description names.
        desc = _text(channel.findtext("description"))
        jm = _JOBSITE.search(desc)
        hosts = {host, jm.group(1).lower()} if jm else {host}

        records: List[JobRecord] = []
        seen: set = set()
        et_items = channel.findall("item")
        blocks = _ITEM_RE.findall(feed_text)
        aligned = len(blocks) == len(et_items)  # byte-for-byte raw when aligned
        for idx, item in enumerate(et_items):
            title = _text(item.findtext("title"))
            url = _text(item.findtext("link"))
            if not title or not url:
                continue
            if _NON_VACANCY_TITLE.search(title):
                self.last_board["non_vacancy_skipped"] += 1
                continue
            parsed = urlparse(url)
            match = _JOB_PATH.match(parsed.path or "")
            if (parsed.scheme != "https" or parsed.netloc.lower() not in hosts
                    or parsed.query or parsed.fragment or not match):
                # A link outside the allowlist is a changed page — an error,
                # never a silently-skipped row (the alpha's doctrine).
                raise VarbiError(
                    f"Varbi {host}: job link outside the allowlist: {url!r}")
            job_id = match.group(1)
            ats_id = f"{host}:{job_id}"
            if ats_id in seen:
                continue
            seen.add(ats_id)
            raw_block = blocks[idx] if aligned else _item_xml(item)
            rec = self._record(ats_id, job_id, title, url, company, host, item, raw_block)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break

        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._enrich_details(records, rl, transport, retry, limiter)
        return records

    def _record(self, ats_id: str, job_id: str, title: str, url: str,
                company: str, host: str, item: ElementTree.Element,
                raw_block: str) -> JobRecord:
        from .base import make_global_id, make_uuid, now_iso

        description = _text(item.findtext("description"))
        # The feed description is HTML; keep it as served (raw carries the XML).
        pub = _text(item.findtext("pubDate"))
        gid = make_global_id(self.provider_name, host, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            description=description,
            is_remote=None,   # EXPLICIT-ONLY: the feed carries no remote flag
            posted_at=_parse_pubdate(pub) or None,
            raw=raw_block,    # byte-for-byte <item> XML as served
            fetched_at=ts,
        )

    def _enrich_details(self, records: List[JobRecord], rl: MinGapRateLimiter,
                        transport, retry, limiter) -> None:
        """Best-effort detail enrichment (location/employment/deadline).

        A 404/410 detail keeps the feed row (the feed is the open-set
        authority; the row is never dropped). [VERIFY] the detail-page field
        shapes against a live tenant.
        """
        from .jsonld_fallback import extract_job_postings

        for rec in records:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status in (404, 410):
                continue  # keep the feed row; do not mark closed on a single miss
            if status != 200:
                continue
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if not postings:
                continue
            posting = postings[0][0]
            if not rec.country_iso:
                loc = posting.get("jobLocation")
                if isinstance(loc, list) and loc:
                    loc = loc[0]
                if isinstance(loc, dict):
                    addr = loc.get("address") if isinstance(loc.get("address"), dict) else loc
                    country = addr.get("addressCountry")
                    if isinstance(country, str) and len(country.strip()) == 2:
                        rec.country_iso = country.strip().upper()
                    city = addr.get("addressLocality")
                    if isinstance(city, str) and city.strip() and not rec.location:
                        rec.location = city.strip()
            deadline = posting.get("validThrough")
            if isinstance(deadline, str) and deadline.strip() and not rec.application_deadline:
                rec.application_deadline = deadline.strip()


def _item_xml(item: ElementTree.Element) -> str:
    """The <item> element re-serialized (ElementTree does not keep byte offsets)."""
    try:
        return ElementTree.tostring(item, encoding="unicode")
    except Exception:
        return ""


def _parse_pubdate(value: str) -> Optional[str]:
    if not value:
        return None
    from email.utils import parsedate_to_datetime
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ") if dt else None


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="varbi", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())