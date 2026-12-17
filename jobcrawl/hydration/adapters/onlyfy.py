#!/usr/bin/env python3
"""
onlyfy career-page adapter (11 boards in the 5,936-board set).

onlyfy career pages live at `https://{slug}.onlyfy.jobs` (alpha ported in
spirit from kalil0321/ats-scrapers `onlyfy.py`, MIT, Copyright (c) 2026
Kalil Bouzigues — re-expressed as original code; see
ATS_ALPHA_GAP_AUDIT.md):

  * a company's page lists its open jobs TEN AT A TIME; the first page
    announces the whole list ("N jobs found" — the first number is the
    whole list; a `pagination-items-count` marker "1-10 out of 20 jobs"
    carries it as the LAST number);
  * a job page carries the posting as schema.org JSON-LD, description
    included; a company that asks not to be indexed publishes no such
    data — its job pages give the description as one paragraph in their
    description tag (meta-description fallback);
  * FAIL-CLOSED list doctrine: a list is returned whole or not at all —
    a list that changes while its pages are read, or comes back SHORTER
    than the announced count, is read once more and fails if it is short
    again (never a partial board).

Card facts: a card prints "place | kind of work | date" (date DD.MM.YYYY,
invalid days like 31.02. left out); the kind text maps to the canonical
employment enum in the two languages the pages print in (full-time /
vollzeit, part-time / teilzeit, internship / Praktikum, freelance /
freiberuflich, befristet / temporary -> TEMPORARY, unbefristet /
permanent -> FULL_TIME). Whole words only — the same card can carry a
department of the company's own.

Routing: `detect()` matches `*.onlyfy.jobs`; provider-specified for the
rest.

[VERIFY] markers flag the pagination parameter and the announcement
phrasings for one live read each.

Live: `python3 adapters/live_runner.py --provider onlyfy --slug <slug> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import re
from datetime import datetime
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

SITE_URL = "https://{slug}.onlyfy.jobs"
PAGE_SIZE = 10
MAX_PAGES = 1_000
MAX_LIST_ATTEMPTS = 2
DEFAULT_GAP_S = 3.0

# Past the first page a job link carries the page it was listed on.
_JOB_PATH = re.compile(r"^/[a-z]{2}(?:-[A-Za-z]{2})?/job/([A-Za-z0-9]+)(?:\?.*)?$")
_LOCALE = re.compile(r"^/[a-z]{2}(?:-[A-Za-z]{2})?$")
_LINK_HREF_RE = re.compile(r'<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]+>")

# "12 jobs found": the first number is the whole list.
_ANNOUNCED_FOUND = re.compile(r"(\d+)\s+(?:jobs?|stellen|vacs?|openings)\s+(?:found|gefunden)",
                             re.IGNORECASE)
# "1-10 out of 20 jobs": the last number is the whole list.
_ANNOUNCED_OUT_OF = re.compile(r"out of\s+(\d+)|von\s+(\d+)\s+(?:jobs?|Stellen)", re.IGNORECASE)

_LISTED_DATE = re.compile(r"^(\d{1,2})\.(\d{1,2})\.(\d{4})$")

# What a card calls the kind of work, in the two languages (whole words).
_KIND_MAP: Tuple[Tuple[re.Pattern, str], ...] = (
    (re.compile(r"\b(full-time|vollzeit)\b", re.IGNORECASE), "FULL_TIME"),
    (re.compile(r"\b(part-time|teilzeit)\b", re.IGNORECASE), "PART_TIME"),
    (re.compile(r"\b(intern|internship|praktikum|praktikant(in)?|werkstudent(in)?|"
                r"working student)\b", re.IGNORECASE), "INTERN"),
    (re.compile(r"\b(freelance|freelancer|freiberuflich|freiberufler)\b", re.IGNORECASE),
     "CONTRACT"),
    (re.compile(r"\b(befristet|temporary|aushilfe|stand-in)\b", re.IGNORECASE), "TEMPORARY"),
    # `unbefristet` is the opposite of `befristet`: the word must start there.
    (re.compile(r"\b(unbefristet|permanent)\b", re.IGNORECASE), "FULL_TIME"),
)

_META_DESC_RE = re.compile(
    r'<meta\b[^>]*name="description"[^>]*content="([^"]*)"', re.IGNORECASE)


class OnlyfyError(RuntimeError):
    """An onlyfy list could not be read whole."""


def _strip(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def _kind_to_employment(text: str) -> Optional[str]:
    for pattern, mapped in _KIND_MAP:
        if pattern.search(text or ""):
            return mapped
    return None


def _facts_line(inner_html: str) -> str:
    """The card's facts line — the child element carrying " | " (the title
    lives in its own element); falls back to the whole stripped text."""
    children = re.findall(r"<(span|div|p|h\d)\b[^>]*>([\s\S]*?)</\1>",
                          inner_html or "", re.IGNORECASE)
    if children:
        for _tag, content in children:
            text = _strip(content)
            if " | " in text:
                return text
        return _strip(children[-1][1])
    return _strip(inner_html)


def _facts(card_text: str) -> Dict[str, Any]:
    """A card prints place, kind of work and date, then company fields."""
    parts = [p.strip() for p in (card_text or "").split(" | ") if p.strip()]
    facts: Dict[str, Any] = {}
    for index, part in enumerate(parts[:3]):
        date = _LISTED_DATE.match(part)
        if date:
            try:
                facts["posted_at"] = datetime(
                    int(date.group(3)), int(date.group(2)), int(date.group(1))
                ).strftime("%Y-%m-%d")
            except ValueError:
                pass  # 31.02. is printed now and then: such a day is left out
            continue
        if index == 0:
            facts["place"] = part
        elif index == 1:
            employment = _kind_to_employment(part)
            if employment:
                facts["employment_type"] = employment
    return facts


def _announced_total(page_text: str) -> Optional[int]:
    m = _ANNOUNCED_FOUND.search(page_text or "")
    if m:
        return int(m.group(1))
    m = _ANNOUNCED_OUT_OF.search(page_text or "")
    if m:
        return int(m.group(1) or m.group(2))
    return None


@register
class OnlyfyAdapter(BoardAdapter):
    provider_name = "onlyfy"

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
        return host == "onlyfy.jobs" or host.endswith(".onlyfy.jobs")

    @staticmethod
    def _resolve_slug(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise OnlyfyError("empty onlyfy slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not (parsed.netloc == "onlyfy.jobs" or parsed.netloc.endswith(".onlyfy.jobs")):
                raise OnlyfyError(f"not an onlyfy URL: {slug!r}")
            label = parsed.netloc[:-len(".onlyfy.jobs")] \
                if parsed.netloc.endswith(".onlyfy.jobs") else ""
            if not label or "." in label:
                raise OnlyfyError(f"not an onlyfy tenant subdomain: {slug!r}")
            s = label
        if "/" in s or "." in s:
            raise OnlyfyError(f"onlyfy slug must be a bare tenant name: {slug!r}")
        return s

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
        from .jsonld_fallback import extract_job_postings

        tenant = self._resolve_slug(slug)
        base = SITE_URL.format(slug=tenant)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"tenant": tenant, "pages": 0, "announced": None,
                           "attempts": 0, "items": 0, "empty_board": False,
                           "details_read": 0, "errors": []}

        # --- the list, whole or not at all --------------------------------------
        collected: Dict[str, Dict[str, Any]] = {}
        total: Optional[int] = None
        for attempt in range(1, MAX_LIST_ATTEMPTS + 1):
            self.last_board["attempts"] = attempt
            attempt_jobs: Dict[str, Dict[str, Any]] = {}
            collected, total = self._walk_list(base, attempt_jobs,
                                               rl, transport, retry, limiter)
            if total is None or len(collected) >= total:
                break
            # Short against the announcement: read once more, then fail closed.
            self.last_board["errors"].append(
                f"list attempt {attempt} collected {len(collected)} < announced {total}")
            if attempt == MAX_LIST_ATTEMPTS:
                raise OnlyfyError(
                    f"onlyfy {tenant!r}: list came back {len(collected)} of an "
                    f"announced {total} twice — failing closed (never a partial board)")

        records: List[JobRecord] = []
        for job_id, entry in collected.items():
            rec = self._record(entry, tenant)
            if rec is None:
                continue
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["announced"] = total
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._hydrate_details(records, tenant, extract_job_postings, rl,
                                  transport, retry, limiter)
        return records

    def _walk_list(self, base: str, jobs: Dict[str, Dict[str, Any]],
                   rl: MinGapRateLimiter, transport, retry, limiter
                   ) -> Tuple[Dict[str, Dict[str, Any]], Optional[int]]:
        """Page through the list until an empty page or the announced total.

        Returns (collected, announced_total). A page that repeats without
        adding new postings fails the walk (the list changed under us).
        """
        locale = ""
        total: Optional[int] = None
        collected = jobs
        for page in range(1, MAX_PAGES + 1):
            # [VERIFY] pagination parameter: `?page=N` on the (locale) root.
            url = f"{base}{locale}/" if page == 1 else f"{base}{locale}/?page={page}"
            if page > 1 and not locale:
                url = f"{base}/?page={page}"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status != 200:
                if page == 1:
                    raise OnlyfyError(f"onlyfy {base}: first list page HTTP {status}")
                break  # end of the list
            text = raw_bytes.decode("utf-8", errors="replace")
            if total is None:
                total = _announced_total(text)
            if page == 1 and total and not any(
                    _JOB_PATH.match((urlparse(m.group(1)).path or ""))
                    for m in _LINK_HREF_RE.finditer(text)):
                # Announces jobs and lists none on page 1: unreadable.
                raise OnlyfyError(
                    f"onlyfy announces {total} jobs and lists none on page 1")
            page_jobs = 0
            for m in _LINK_HREF_RE.finditer(text):
                href = html_mod.unescape(m.group(1))
                pm = _JOB_PATH.match(urlparse(href).path or "")
                if not pm:
                    continue
                if not locale:
                    lm = _LOCALE.match(urlparse(href).path.rsplit("/job/", 1)[0] or "")
                    if lm:
                        locale = lm.group(0)
                job_id = pm.group(1)
                if job_id in collected:
                    continue
                facts = _facts(_facts_line(m.group(2)))
                collected[job_id] = {"job_id": job_id, "locale": locale,
                                     "href": href, **facts}
                page_jobs += 1
            if page_jobs == 0:
                break  # empty page -> natural end
        return collected, total

    def _record(self, entry: Dict[str, Any], tenant: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = entry.get("job_id")
        href = entry.get("href") or ""
        if not job_id:
            return None
        url = href if href.startswith("http") else f"https://{tenant}.onlyfy.jobs{href}"
        parsed = urlparse(url)
        gid = make_global_id(self.provider_name, tenant, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
            + (f"?{parsed.query}" if parsed.query else ""),
            title="",  # the card carries no title: the detail page fills it
            company=tenant,
            ats_type=self.provider_name,
            location=entry.get("place") or "",
            employment_type=entry.get("employment_type"),
            posted_at=entry.get("posted_at"),
            description="",  # filled from the detail page (JSON-LD or meta)
            is_remote=None,  # EXPLICIT-ONLY (detail JSON-LD TELECOMMUTE fills it)
            raw=href,        # the card link as served
            fetched_at=ts,
        )

    def _hydrate_details(self, records: List[JobRecord], tenant: str,
                         extract_job_postings,
                         rl: MinGapRateLimiter, transport, retry, limiter) -> None:
        for rec in records:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status != 200:
                continue  # best-effort: the card row stands
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if postings:
                posting = postings[0][0]
                title = posting.get("title")
                if isinstance(title, str) and title.strip() and not rec.title:
                    rec.title = title.strip()
                desc = posting.get("description")
                if isinstance(desc, str):
                    from .company_pages import _strip_html
                    body = _strip_html(desc).strip()
                    if body and not rec.description:
                        rec.description = body[:25_000]
                org = posting.get("hiringOrganization")
                if isinstance(org, dict) and isinstance(org.get("name"), str) \
                        and org["name"].strip() and (not rec.company or rec.company == tenant):
                    # The JSON-LD employer is authoritative over the subdomain guess.
                    rec.company = " ".join(org["name"].split())
                if posting.get("jobLocationType") == "TELECOMMUTE" and rec.is_remote is None:
                    rec.is_remote = True
                    rec.workplace_type = rec.workplace_type or "remote"
                if not rec.country_iso:
                    loc = posting.get("jobLocation")
                    if isinstance(loc, list) and loc:
                        loc = loc[0]
                    if isinstance(loc, dict):
                        addr = loc.get("address") if isinstance(loc.get("address"), dict) else loc
                        country = addr.get("addressCountry")
                        if isinstance(country, str) and len(country.strip()) == 2:
                            rec.country_iso = country.strip().upper()
            elif not rec.description:
                # No-indexing companies: the description tag carries one paragraph.
                mm = _META_DESC_RE.search(text)
                if mm and mm.group(1).strip():
                    rec.description = html_mod.unescape(mm.group(1)).strip()[:25_000]
            if not rec.title:
                # Last resort: the page <title>.
                tm = re.search(r"<title[^>]*>([\s\S]*?)</title>", text, re.IGNORECASE)
                if tm:
                    rec.title = _strip(tm.group(1))[:300]


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="onlyfy", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())