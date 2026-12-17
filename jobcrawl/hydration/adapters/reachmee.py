#!/usr/bin/env python3
"""
ReachMee career-site adapter (76 boards in the 5,936-board set).

A ReachMee board is named by the address of its job list, which carries the
customer's instance, its number, the site, the site's validator and the
language (alpha ported in spirit from kalil0321/ats-scrapers `reachmee.py`,
MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as original code;
see ATS_ALPHA_GAP_AUDIT.md):

    https://web103.reachmee.com/ext/I018/846/main?site=6&validator=<32hex>&lang=SE

The list is ONE table (`#jobsTable`) whose columns each customer picks:
always the title, and as configured the place, the county, the country, the
department, the reference, the kind of employment, the publication date and
the closing date. Each column is read BY ITS FIELD ID (the `<th id="col-N">`
/ `<td headers="col-N">`), whatever its heading says:

    col-2 assignment | col-3 reference | col-5 published | col-6 closing
    col-7 country    | col-8 county    | col-9 place      | col-10 position
    col-11 unit      | col-12 department | col-14 field  | col-17 employment

Older sites name each cell's column (`headers`); newer ones keep the heading
order (positional). A row that opens no job (an empty list's notice) is no
job. An OPEN APPLICATION or standing call for interest ("intresseanmälan",
"spontan ansökan", "open application", "expression of interest", ...) is
listed like a job but offers none — LEFT OUT (counted).

A job's page carries its full title, description, reference number and, when
the employer takes applications online, the link to its form (best-effort
detail enrichment; a page that cannot be read leaves the row as listed).

Doctrines: a 404 list is company_not_found; a redirected list is an error
(the board moved); `ats_id` is namespaced `{instance}/{customer}/{job_id}`.

Routing: `detect()` matches `webNNN.reachmee.com` hosts; the board ADDRESS
(carries site/validator/lang) is provider-specified.

[VERIFY] markers flag the _kind/_country label patterns and the detail-page
shapes for one live read each.

Live: `python3 adapters/live_runner.py --provider reachmee --url 'https://web103.reachmee.com/ext/I018/846/main?site=6&validator=<32hex>&lang=SE' --limit N --live`.
"""

from __future__ import annotations

import json
import re
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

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

_HOST = re.compile(r"web\d{1,4}\.reachmee\.com", re.IGNORECASE)
_PATH = re.compile(r"/ext/(I\d{1,5})/(\d{1,7})(?:/(?:main|job|apply))?/?", re.IGNORECASE)
_VALIDATOR = re.compile(r"[0-9a-f]{32}", re.IGNORECASE)
_JOB_ID = re.compile(r"\d{1,10}")
_DATE = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")

# Field ids of the list's columns (whatever the heading says).
_ASSIGNMENT = "col-2"
_REFERENCE = "col-3"
_PUBLISHED = "col-5"
_CLOSING = "col-6"
_COUNTRY = "col-7"
_COUNTY = "col-8"
_PLACE = "col-9"
_POSITION = "col-10"
_UNIT = "col-11"
_DEPARTMENT = "col-12"
_FIELD = "col-14"
_EMPLOYMENT = "col-17"

# An open application / standing call for interest is listed like a job but
# offers none. In English only a title that IS the phrase (alone or before a
# separator) counts — "Open Application Security Engineer" is a job.
_OPEN_APPLICATION = re.compile(
    r"^\s*(?:generell\s+)?intresseanm[äa]lan\b|\(intresseanm[äa]lan\)"
    r"|\bspontan\s?a?ns[öo]kan\b|\böppen ans[öo]kan\b|\båpen søknad\b|"
    r"^\s*(?:(?:open|general|unsolicited|spontaneous) application"
    r"|expression of interest)(?:\s*[-–—:(|/,].*)?$",
    re.IGNORECASE,
)

# [VERIFY] kind-of-work labels (Nordic + EN + DE) -> employment / engagement.
_FULL_TIME = re.compile(r"\b(?:heltid|full[- ]?time|vollzeit|permanent full)\b", re.IGNORECASE)
_PART_TIME = re.compile(r"\b(?:deltid|part[- ]?time|teilzeit)\b", re.IGNORECASE)
_FIXED_TERM = re.compile(r"\b(?:tidsb[äe]nskad|fast[- ]?term|contract|befristet|temporary|vikariat)\b", re.IGNORECASE)
_PERMANENT = re.compile(r"\b(?:tillsvidare|fast anst[äa]llning|permanent|unbefristet)\b", re.IGNORECASE)

# [VERIFY] a small country-name -> alpha-2 map for the board set's regions;
# a 2-letter code passes through; an unknown name leaves country_iso unset
# (never guessed).
_COUNTRIES = {
    "sverige": "SE", "sweden": "SE", "danmark": "DK", "denmark": "DK",
    "suomi": "FI", "finland": "FI", "norge": "NO", "norway": "NO",
    "tyskland": "DE", "germany": "DE", "deutschland": "DE", "nederland": "NL",
    "netherlands": "NL", "danmarque": "DK", "estego": "EE", "estonia": "EE",
    "latvija": "LV", "latvia": "LV", "lietuva": "LT", "lithuania": "LT",
    "island": "IS", "iceland": "IS", "polen": "PL", "poland": "PL",
}


class ReachMeeError(RuntimeError):
    """A ReachMee board could not be read."""


class _Board:
    """One ReachMee site: where its list is and how its jobs are named."""

    __slots__ = ("customer", "host", "instance", "lang", "site", "validator")

    def __init__(self, address: str) -> None:
        parts = urlparse(address.strip())
        query = parse_qs(parts.query)
        host = (parts.hostname or "").lower()
        if not _HOST.match(host):
            raise ReachMeeError(f"not a ReachMee host: {address!r}")
        pm = _PATH.match(parts.path or "")
        if not pm:
            raise ReachMeeError(f"not a ReachMee board path: {address!r}")
        self.instance = pm.group(1)
        self.customer = pm.group(2)
        self.host = host
        self.site = (query.get("site") or [""])[0]
        self.validator = (query.get("validator") or [""])[0]
        self.lang = (query.get("lang") or ["SE"])[0]
        if not _VALIDATOR.fullmatch(self.validator or ""):
            # A missing/odd validator still lets the list be attempted; the
            # site itself is the authority (a wrong validator just 404s).
            pass

    @property
    def base(self) -> str:
        return f"https://{self.host}/ext/{self.instance}/{self.customer}"

    @property
    def list_url(self) -> str:
        return (f"{self.base}/main?site={self.site}"
                f"&validator={self.validator}&lang={self.lang}")

    def page(self, kind: str, job_id: str) -> str:
        return (f"{self.base}/{kind}?site={self.site}&lang={self.lang}"
                f"&validator={self.validator}&job_id={job_id}")

    def job_id(self, url: str) -> Optional[str]:
        parts = urlparse(url)
        q = parse_qs(parts.query)
        jid = (q.get("job_id") or [""])[0]
        return jid if _JOB_ID.fullmatch(jid or "") else None


class _JobsTableParser(HTMLParser):
    """Extract `#jobsTable`: thead column ids + tbody rows (cells, job links).

    A row is a job only when it OPENS one (an `onclick`, or an anchor whose
    href carries `job_id=`); the job id comes from the anchor (preferred) or
    the onclick. An empty list's notice row (opens nothing) is dropped.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.columns: List[str] = []          # thead th ids, in order
        self.rows: List[Dict[str, Any]] = []  # {cells:{col:text}, job_id, opens}
        self.jobs_none = False
        self._table_depth = 0
        self._in_table = False
        self._in_thead = False
        self._in_tbody = False
        self._in_td = False
        self._cur_th_id: Optional[str] = None
        self._cur_row: Optional[Dict[str, Any]] = None
        self._cur_cell_col: Optional[str] = None
        self._cur_cell_headers: Optional[str] = None
        self._cell_text: List[str] = []
        self._td_index = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = (a.get("class") or "").lower()
        if tag == "table":
            if (a.get("id") or "").lower() == "jobstable":
                self._in_table = True
                self._table_depth = 1
            elif self._in_table:
                self._table_depth += 1
            return
        if not self._in_table:
            if "jobs-none" in cls.split():
                self.jobs_none = True
            return
        if tag == "thead":
            self._in_thead = True
        elif tag == "th" and self._in_thead:
            self._cur_th_id = a.get("id") or ""
            if self._cur_th_id:
                self.columns.append(self._cur_th_id)
        elif tag == "tbody":
            self._in_tbody = True
        elif tag == "tr" and self._in_tbody:
            onclick = a.get("onclick") or ""
            self._cur_row = {"cells": {}, "job_id": None,
                             "opens": bool(onclick), "onclick": onclick}
            self._td_index = 0
        elif tag == "td" and self._cur_row is not None:
            self._in_td = True
            self._cur_cell_col = a.get("id") or None
            self._cur_cell_headers = a.get("headers") or None
            self._cell_text = []
            self._td_index += 1
        elif tag == "a" and self._cur_row is not None:
            href = a.get("href") or ""
            if "job_id=" in href:
                self._cur_row["opens"] = True
                m = re.search(r"job_id=(\d{1,10})", href)
                if m:
                    self._cur_row["job_id"] = m.group(1)  # anchor wins

    def handle_endtag(self, tag):
        if tag == "table" and self._in_table:
            self._table_depth -= 1
            if self._table_depth <= 0:
                self._in_table = False
            return
        if not self._in_table:
            return
        if tag == "thead":
            self._in_thead = False
        elif tag == "th":
            self._cur_th_id = None
        elif tag == "tbody":
            self._in_tbody = False
        elif tag == "td" and self._cur_row is not None and self._in_td:
            text = re.sub(r"\s+", " ", "".join(self._cell_text)).strip()
            # Column id: the cell's own id, else its `headers`, else positional.
            pos = self._td_index - 1
            col = (self._cur_cell_col or self._cur_cell_headers
                   or (self.columns[pos] if pos < len(self.columns) else None))
            if col:
                self._cur_row["cells"][col] = text
            self._in_td = False
            self._cur_cell_col = None
            self._cur_cell_headers = None
            self._cell_text = []
        elif tag == "tr" and self._cur_row is not None:
            row = self._cur_row
            # Job id fallback: the onclick (openJob(111) / job_id=111 / digits).
            if row["job_id"] is None and row["onclick"]:
                m = (re.search(r"job_id=(\d{1,10})", row["onclick"])
                     or re.search(r"(\d{1,10})", row["onclick"]))
                if m:
                    row["job_id"] = m.group(1)
            # A row that opens no job is no job (an empty list's notice).
            if row["onclick"] or row["opens"] or row["job_id"]:
                self.rows.append(row)
            self._cur_row = None

    def handle_data(self, data):
        if self._in_td:
            self._cell_text.append(data)


def _kind(label: Optional[str]) -> Tuple[Optional[str], Optional[str]]:
    """(employment_type, engagement_type) from the kind-of-work cell text."""
    if not label:
        return None, None
    full, part = bool(_FULL_TIME.search(label)), bool(_PART_TIME.search(label))
    employment = ("FULL_TIME" if full else "PART_TIME") if full != part else None
    engagement = None
    if _FIXED_TERM.search(label):
        engagement = "fixed_term"
    elif _PERMANENT.search(label):
        engagement = "permanent"
    return employment, engagement


def _country(name: Optional[str]) -> Optional[str]:
    if not name:
        return None
    n = name.strip()
    if len(n) == 2 and n.isalpha():
        return n.upper()
    return _COUNTRIES.get(n.casefold())


def _day(text: Optional[str]) -> Optional[str]:
    """A date the list prints as YYYY-MM-DD -> the same string (date-only)."""
    if not text:
        return None
    m = _DATE.search(text)
    return m.group(0) if m else None


@register
class ReachMeeAdapter(BoardAdapter):
    provider_name = "reachmee"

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
        return bool(_HOST.match(host))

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
        board = _Board(slug)  # raises ReachMeeError on a non-ReachMee address
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": board.base, "pages": 0, "items": 0,
                           "empty_board": False, "open_application_skipped": 0,
                           "details_read": 0, "errors": []}

        rl.wait()
        status, raw_bytes, headers = _run_fetch(board.list_url, transport, retry, limiter)
        self.last_board["pages"] += 1
        if status == 404:
            raise ReachMeeError(f"ReachMee company_not_found: no site at {board.list_url}")
        if status in (301, 302, 303, 307, 308):
            target = ""
            for k, v in (headers or {}).items():
                if k.lower() == "location":
                    target = v
                    break
            raise ReachMeeError(
                f"ReachMee ({board.base}) list moved to {target!r} [VERIFY transport "
                f"redirect policy — a moved list is not read]")
        if status != 200:
            raise ReachMeeError(f"ReachMee list HTTP {status} at {board.list_url}")

        text = raw_bytes.decode("utf-8", errors="replace")
        parser = _JobsTableParser()
        try:
            parser.feed(text)
            parser.close()
        except Exception:
            pass  # a tolerant parser: keep whatever rows were captured
        if not parser.rows and parser.jobs_none:
            self.last_board["empty_board"] = True
            return []
        if not parser.rows:
            raise ReachMeeError(
                f"ReachMee ({board.base}) returned an unrecognized job list")

        records: List[JobRecord] = []
        seen: set = set()
        for row in parser.rows:
            job_id = row.get("job_id")
            if not job_id:
                continue
            cells = row.get("cells") or {}
            title = (cells.get(_POSITION) or cells.get(_FIELD) or "").strip()
            # The title column is always present; fall back to any non-empty cell.
            if not title:
                title = next((v.strip() for v in cells.values() if v.strip()), "")
            if not title:
                continue
            if _OPEN_APPLICATION.search(title):
                self.last_board["open_application_skipped"] += 1
                continue
            ats_id = f"{board.instance}/{board.customer}/{job_id}"
            if ats_id in seen:
                continue
            seen.add(ats_id)
            rec = self._record(board, ats_id, job_id, title, cells)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break

        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._enrich_details(records, board, rl, transport, retry, limiter)
        return records

    def _record(self, board: _Board, ats_id: str, job_id: str, title: str,
                cells: Dict[str, str]) -> JobRecord:
        from .base import make_global_id, make_uuid, now_iso

        place = (cells.get(_PLACE) or "").strip()
        county = (cells.get(_COUNTY) or "").strip()
        country_name = (cells.get(_COUNTRY) or "").strip()
        country = _country(country_name)
        loc_parts = [p for p in (place, county, country_name) if p]
        location = ", ".join(loc_parts)

        unit = (cells.get(_UNIT) or "").strip()
        department = (cells.get(_DEPARTMENT) or "").strip()
        dept = unit or department or None
        team = department if unit else None

        kind = (cells.get(_EMPLOYMENT) or "").strip()
        employment, engagement = _kind(kind)

        reference = (cells.get(_REFERENCE) or cells.get(_ASSIGNMENT) or "").strip() or None

        ts = now_iso()
        gid = make_global_id(self.provider_name, board.base, job_id)
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            requisition_id=reference,
            url=board.page("job", job_id),
            title=title,
            company=board.host,
            ats_type=self.provider_name,
            location=location,
            country_iso=country,
            department=dept,
            team=team,
            employment_type=employment,
            commitment=kind or None,
            engagement_type=engagement,
            posted_at=_day(cells.get(_PUBLISHED)),
            application_deadline=_day(cells.get(_CLOSING)),
            description="",  # filled from the job page (best-effort)
            is_remote=None,  # EXPLICIT-ONLY: the list carries no remote flag
            # ReachMee's source is an HTML table; the stdlib parser does not
            # retain <tr> byte spans, so `raw` is the row's extracted cell
            # fields (field-id -> text) as served — faithful row content.
            raw=json.dumps(cells, ensure_ascii=False),
            fetched_at=ts,
        )

    def _enrich_details(self, records: List[JobRecord], board: _Board,
                        rl: MinGapRateLimiter, transport, retry, limiter) -> None:
        """Best-effort: the job page's description (a page that cannot be read
        leaves the row as listed). [VERIFY] the job-page description selector."""
        from .jsonld_fallback import extract_job_postings

        for rec in records:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status != 200:
                continue  # best-effort: the listed row stands
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if postings:
                desc = postings[0][0].get("description")
                if isinstance(desc, str) and desc.strip() and not rec.description:
                    from .company_pages import _strip_html
                    rec.description = _strip_html(desc)[:25_000]
                elif not rec.description:
                    # Older pages: a description block / main content.
                    m = re.search(r'<div[^>]+class="[^"]*\bdescription\b[^"]*"[^>]*>([\s\S]*?)</div>',
                                  text, re.IGNORECASE)
                    if m:
                        from .company_pages import _strip_html
                        rec.description = _strip_html(m.group(1))[:25_000]


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="reachmee", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())