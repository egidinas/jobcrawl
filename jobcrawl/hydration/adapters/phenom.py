#!/usr/bin/env python3
"""
Phenom (PhenomPeople) board adapter — Thales class.

Phenom-powered career sites (careers.thalesgroup.com, Bell Canada, GE
Healthcare, T-Mobile, ...) share one search-widget endpoint (alpha ported in
spirit from kalil0321/ats-scrapers `phenom.py`, MIT, Copyright (c) 2026 Kalil
Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    POST {base_url}/widgets
         payload: deviceType, country, lang, pagination,
                  ddoKey: "refineSearch", pageName: "search-results"
    The endpoint requires a CSRF token seeded by a prior
    GET {base_url}/{country}/{lang}/search-results (token comes back as a
    cookie; replayed on the POST).

Tenants vary on country ("ca"/"global"/"us") and locale ("en_ca"/"en_global"/
"en_us"). Resolution: explicit `base|country|lang` slug, else a homepage link
regex `/{cc}/{lang}/search-results`, else a bounded probe of
[("global","en_global"), ("us","en_us"), ("de","de")] (logged).

Alpha facts implemented:
  * the first response carries `totalHits`; the search serves only the first
    RESULT_WINDOW rows of a query, so a larger search is SPLIT BY FACET
    (category, then state, ...) until every part fits. Facet value counts
    come from the response (no probe requests). A partition is treated as
    exhaustive only when the chosen facet's counts sum to totalHits (jobs
    with no facet value belong to none of its values) — otherwise the walk
    is flagged capped/unresolved for the serial fallback (the same doctrine
    as the Workday/EURES cap fixes: never silently truncate).
  * listings carry `descriptionTeaser` (first 200-300 chars); the FULL text
    comes from `POST /widgets {"ddoKey": "jobDetail", "jobId": ...}` — with
    a session-free fallback: the job page `GET {base}/{cc}/{lang}/job/{id}`
    embeds the same block in `phApp.ddo = {...}`.
  * `postingStatus` in {closed, expired, filled} -> the row is marked
    `is_stale` (closure recorded, rows never silently dropped).

Routing note: Phenom sites are employer-branded — there is NO reliable URL
pattern, so `detect()` is False by design and the adapter is
provider-specified (`--provider phenom`). `get_scraper_for_url` still routes
those URLs to the JSON-LD fallback when the site embeds JobPosting blocks.

[VERIFY] markers flag the payload pagination keys, the jobs/facets envelope
nesting, and the CSRF replay mechanism for one live read each.

Live: `python3 adapters/live_runner.py --provider phenom --slug <base>|<cc>|<lang> --limit N --live`.
"""

from __future__ import annotations
from .base import USER_AGENT

import json
import re
from typing import Any, Dict, List, Optional, Set, Tuple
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
from .workday import _facet_plan  # shape-tolerant facet parser (same package)

DEFAULT_GAP_S = 3.0
RESULT_WINDOW = 100            # [VERIFY] max rows one query serves
MAX_PARTITION_DEPTH = 4
PARTITION_FIELDS = ("category", "state", "country", "city")
_CLOSED_POSTING_STATUSES = frozenset({"closed", "expired", "filled"})

_CSRF_RE = re.compile(r'"csrfToken"\s*:\s*"([^"]+)"')
_SITE_PATH_RE = re.compile(r'href="(/([a-z]{2,6})/([a-z]{2})/search-results)')
_PROBE_COMBOS = (("global", "en_global"), ("us", "en_us"), ("de", "de"))


class PhenomError(RuntimeError):
    """A Phenom board could not be read safely."""


def _total_and_jobs(data: Any) -> Tuple[Optional[int], List[Any], Any]:
    """(totalHits, jobs list, facets container) — tolerant of nesting [VERIFY]."""
    total = None
    jobs: List[Any] = []
    facets = None
    if not isinstance(data, dict):
        return total, jobs, facets
    for container in (data, data.get("result"), data.get("data")):
        if not isinstance(container, dict):
            continue
        if total is None:
            for key in ("totalHits", "total", "hits"):
                v = container.get(key)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    total = int(v)
                    break
        if not jobs:
            for key in ("jobs", "results", "hits", "records", "jobResults"):
                v = container.get(key)
                if isinstance(v, list):
                    jobs = v
                    break
        if facets is None:
            facets = container.get("facets")
        if total is not None and jobs:
            break
    return total, jobs, facets


@register
class PhenomAdapter(BoardAdapter):
    provider_name = "phenom"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        # Employer-branded domains: no reliable URL pattern (by design).
        # Provider-specified only; see the module docstring.
        return False

    # --- slug / country-lang resolution --------------------------------------

    @staticmethod
    def _parse_slug(slug: str) -> Tuple[str, Optional[str], Optional[str]]:
        s = (slug or "").strip()
        if not s:
            raise PhenomError("empty phenom slug")
        cc = lang = None
        if "|" in s:
            s, _, rest = s.partition("|")
            s = s.strip()
            parts = [p.strip() for p in rest.split("|") if p.strip()]
            cc = parts[0] if len(parts) > 0 else None
            lang = parts[1] if len(parts) > 1 else None
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise PhenomError(f"not a usable phenom base URL: {slug!r}")
            s = f"{parsed.scheme}://{parsed.netloc}"
        else:
            s = f"https://{s}"
        return s.rstrip("/"), cc, lang

    def _resolve_country_lang(self, base: str, cc: Optional[str], lang: Optional[str],
                              rl: MinGapRateLimiter, transport, retry, limiter) -> Tuple[str, str]:
        """Explicit combo, else homepage link regex, else a bounded probe."""
        if cc and lang:
            return cc, lang
        rl.wait()
        status, raw_bytes, _ = _run_fetch(base, transport, retry, limiter, headers_out=True)
        self.last_board["pages"] += 1
        if status == 200:
            text = raw_bytes.decode("utf-8", errors="replace")
            m = _SITE_PATH_RE.search(text)
            if m:
                return (cc or m.group(2)), (lang or m.group(3))
        for probe_cc, probe_lang in _PROBE_COMBOS:
            if cc and probe_cc != cc:
                continue
            if lang and probe_lang != lang:
                continue
            rl.wait()
            status, raw_bytes, _ = _run_fetch(
                f"{base}/{probe_cc}/{probe_lang}/search-results", transport, retry, limiter,
                headers_out=True)
            self.last_board["pages"] += 1
            if status == 200:
                self.last_board["country_lang_probe"] = [probe_cc, probe_lang]
                return probe_cc, probe_lang
        raise PhenomError(
            f"cannot resolve country/lang for {base} (homepage link + probe failed; "
            f"pass 'base|country|lang' explicitly)")

    # --- the CSRF-seeded widget search ----------------------------------------

    def _csrf(self, base: str, cc: str, lang: str, rl: MinGapRateLimiter,
              transport, retry, limiter) -> Tuple[str, Optional[str]]:
        """Seed the CSRF token: (cookie_header, token_or_None). [VERIFY] replay."""
        rl.wait()
        status, raw_bytes, headers = _run_fetch(
            f"{base}/{cc}/{lang}/search-results", transport, retry, limiter, headers_out=True)
        self.last_board["pages"] += 1
        if status != 200:
            raise PhenomError(f"search-results page HTTP {status} for {base} ({cc}/{lang})")
        text = raw_bytes.decode("utf-8", errors="replace")
        m = _CSRF_RE.search(text)
        cookie = None
        if isinstance(headers, dict):
            for k, v in headers.items():
                if k.lower() == "set-cookie" and v:
                    cookie = v.split(";", 1)[0]
                    break
        return (cookie or ""), (m.group(1) if m else None)

    def _widgets_post(self, base: str, payload: Dict[str, Any], cookie: Optional[str],
                      rl: MinGapRateLimiter, transport, retry, limiter) -> Tuple[int, Any]:
        headers = {"Content-Type": "application/json"}
        if cookie:
            headers["Cookie"] = cookie
        rl.wait()
        status, raw_bytes, _ = _run_fetch(f"{base}/widgets", transport, retry, limiter,
                                          body=payload, extra_headers=headers)
        self.last_board["pages"] += 1
        if status != 200:
            return status, None
        try:
            return status, json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return status, None

    # --- fetching ---------------------------------------------------------------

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
        max_depth: int = MAX_PARTITION_DEPTH,
    ) -> List[JobRecord]:
        base, cc0, lang0 = self._parse_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "pages": 0, "items": 0, "totalHits": None,
                           "capped": False, "partitioned": False, "errors": [],
                           "closed": 0, "details_read": 0}

        cc, lang = self._resolve_country_lang(base, cc0, lang0, rl, transport, retry, limiter)
        self.last_board["country"], self.last_board["lang"] = cc, lang
        cookie, token = self._csrf(base, cc, lang, rl, transport, retry, limiter)
        self.last_board["csrf_seed"] = bool(token)

        seen_ids: Set[str] = set()
        records: List[JobRecord] = []
        self._search(base, cc, lang, cookie, {}, 0, max_depth, seen_ids, records,
                     rl, transport, retry, limiter, limit)

        self.last_board["items"] = len(records)
        if include_details and records:
            self._hydrate_details(base, cc, lang, cookie, records, rl,
                                  transport, retry, limiter)
        return records[:limit] if limit else records

    def _search(self, base: str, cc: str, lang: str, cookie: Optional[str],
                applied: Dict[str, List[str]], depth: int, max_depth: int,
                seen_ids: Set[str], records: List[JobRecord], rl: MinGapRateLimiter,
                transport, retry, limiter, limit: Optional[int]) -> None:
        board = self.last_board
        payload: Dict[str, Any] = {
            "ddoKey": "refineSearch",
            "pageName": "search-results",
            "deviceType": "desktop",
            "country": cc,
            "lang": lang,
            # [VERIFY] pagination keys against one live tenant:
            "offset": 0,
            "rows": RESULT_WINDOW,
        }
        if applied:
            payload["appliedFacets"] = applied  # [VERIFY] facet payload key
        if cookie:
            payload["csrfToken"] = cookie.split("=", 1)[-1] if "=" in cookie else None

        status, data = self._widgets_post(base, payload, cookie, rl, transport, retry, limiter)
        if status != 200 or data is None:
            board["errors"].append(f"widgets search HTTP {status} (facets={applied or '{}'})")
            return
        total, jobs, facets = _total_and_jobs(data)
        if not applied and total is not None:
            board["totalHits"] = total

        # Window cap: a query serves at most RESULT_WINDOW rows.
        if total is not None and total > RESULT_WINDOW and depth < max_depth:
            board["capped"] = True
            plan = _facet_plan({"facets": facets} if facets is not None else {})
            chosen = None
            for key, values in plan:
                field_norm = key.lower().replace(" ", "")
                for pf in PARTITION_FIELDS:
                    if pf in field_norm:
                        chosen = (key, values)
                        break
                if chosen:
                    break
            if chosen and sum(c for _, c in chosen[1]) == total:
                # Exhaustiveness proof (counts sum to total) -> partition.
                board["partitioned"] = True
                field_key, values = chosen
                for value, _count in values:
                    if limit is not None and len(records) >= limit:
                        break
                    self._search(base, cc, lang, cookie, {field_key: [value]},
                                 depth + 1, max_depth, seen_ids, records,
                                 rl, transport, retry, limiter, limit)
                return
            board["errors"].append(
                f"totalHits={total} > window {RESULT_WINDOW}; facet partition "
                f"cannot prove completeness — UNRESOLVED, route to serial fallback")
            return
        if total is not None and total > RESULT_WINDOW:
            board["capped"] = True
            board["errors"].append(
                f"totalHits={total} > window {RESULT_WINDOW}; depth limit reached — "
                f"UNRESOLVED, route to serial fallback")
            return

        new = 0
        for job in jobs:
            if not isinstance(job, dict):
                continue
            rec = self._record(job, base, cc, lang)
            if rec is None:
                continue
            if rec.ats_id in seen_ids:
                continue
            seen_ids.add(rec.ats_id)
            if rec.is_stale:
                board["closed"] += 1
            records.append(rec)
            new += 1
            if limit is not None and len(records) >= limit:
                break
        # [VERIFY] offset pagination for total <= window is unnecessary; if a
        # tenant serves fewer rows than totalHits without facets, flag it.
        if total is not None and new == 0 and jobs:
            board["errors"].append("query returned no new jobs (wrap?) — stopping")

    # --- record mapping ---------------------------------------------------------

    def _record(self, job: Dict[str, Any], base: str, cc: str, lang: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = str(job.get("jobId") or job.get("id") or job.get("reference") or "")
        title = job.get("title") or job.get("name")
        title = title.strip() if isinstance(title, str) and title.strip() else None
        if not title:
            return None
        if not job_id:
            job_id = job.get("jobUrl") or title  # [VERIFY] id key

        status = job.get("postingStatus")
        is_stale = isinstance(status, str) and status.strip().lower() in _CLOSED_POSTING_STATUSES

        location = ""
        for key in ("location", "city", "address"):
            v = job.get(key)
            if isinstance(v, str) and v.strip():
                location = v.strip()
                break
        country = job.get("country") if isinstance(job.get("country"), str) else None

        job_url = job.get("jobUrl")
        if isinstance(job_url, str) and job_url.strip():
            url = job_url.strip()
            if url.startswith("/"):
                url = f"{base}{url}"
        else:
            url = f"{base}/{cc}/{lang}/job/{job_id}"

        teaser = job.get("descriptionTeaser")
        gid = make_global_id(self.provider_name, base, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            requisition_id=str(job.get("reference")) if job.get("reference") else None,
            url=url,
            title=title,
            company=job.get("companyName") if isinstance(job.get("companyName"), str) else base.split("//")[-1],
            ats_type=self.provider_name,
            location=location,
            country_iso=country.upper() if isinstance(country, str) and len(country.strip()) == 2 else None,
            description=teaser.strip() if isinstance(teaser, str) and teaser.strip() else "",
            is_stale=is_stale if is_stale else None,
            is_remote=None,   # EXPLICIT-ONLY (teasers carry no remote flag)
            raw=json.dumps(job, ensure_ascii=False),
            fetched_at=ts,
        )

    # --- detail hydration (ddoKey jobDetail; phApp.ddo page fallback) ------------

    def _hydrate_details(self, base: str, cc: str, lang: str, cookie: Optional[str],
                         records: List[JobRecord], rl: MinGapRateLimiter,
                         transport, retry, limiter) -> None:
        for rec in records:
            job_id = rec.ats_id
            rl.wait()
            payload = {"ddoKey": "jobDetail", "jobId": job_id, "country": cc, "lang": lang,
                       "deviceType": "desktop", "pageName": "search-results"}
            if cookie:
                payload["csrfToken"] = cookie.split("=", 1)[-1] if "=" in cookie else None
            status, data = self._widgets_post(base, payload, cookie, rl, transport, retry, limiter)
            self.last_board["details_read"] += 1
            desc = _find_description(data) if data is not None else None
            if desc is None:
                # Session-free fallback: the job page embeds phApp.ddo = {...}.
                rl.wait()
                status2, raw_bytes, _ = _run_fetch(
                    f"{base}/{cc}/{lang}/job/{job_id}", transport, retry, limiter)
                self.last_board["details_read"] += 1
                if status2 == 410:
                    rec.is_stale = True
                    self.last_board["closed"] += 1
                    continue
                if status2 == 200:
                    text = raw_bytes.decode("utf-8", errors="replace")
                    m = re.search(r"phApp\.ddo\s*=\s*", text)
                    if m:
                        decoder = json.JSONDecoder()
                        try:
                            obj, _end = decoder.raw_decode(text[m.end():].lstrip())
                        except ValueError:
                            obj = None
                        if obj is not None:
                            desc = _find_description(obj)
            if desc:
                rec.description = desc  # proven-truncation replacement (teaser -> full)

def _find_description(obj: Any) -> Optional[str]:
    """Lenient hunt for the full description in a jobDetail answer [VERIFY]."""
    if isinstance(obj, dict):
        for key in ("description", "jobDescription", "fullDescription"):
            v = obj.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
        for v in obj.values():
            found = _find_description(v)
            if found:
                return found
    elif isinstance(obj, list):
        for v in obj:
            found = _find_description(v)
            if found:
                return found
    return None


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter],
               body: Optional[Dict[str, Any]] = None,
               extra_headers: Optional[Dict[str, str]] = None,
               headers_out: bool = False):
    """Sync wrapper around the shared retry/breaker path (probe_verify).

    `headers_out=True` also returns the response headers (the CSRF cookie
    seed needs Set-Cookie). The honest identifying UA is always sent.
    """
    import asyncio

    merged = {"User-Agent": USER_AGENT}
    if extra_headers:
        merged.update(extra_headers)

    async def _go():
        return await fetch_with_retry(
            url, provider="phenom", transport=transport, retry=retry, limiter=limiter,
            method="POST" if body is not None else "GET",
            json_body=body, headers=merged,
        )

    result = asyncio.run(_go())
    return result  # (status, body, headers)


# `_run_fetch(..., headers_out=True)` returns the 3-tuple either way; the flag
# documents intent (the CSRF path consumes headers).