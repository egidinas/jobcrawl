#!/usr/bin/env python3
"""
Jobvite (jobs.jobvite.com) board adapter.

Public careers pages:
    GET https://jobs.jobvite.com/{slug}/search?                 (listing, paginated)
    GET https://jobs.jobvite.com/{slug}/job/{jobId}             (detail)

This adapter parses the public listing HTML for job links/ids and fetches
detail pages for JSON-LD / metadata when available. It is stdlib-only.

Reference contract: kalil0321/ats-scrapers `jobvite.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: Jobvite listing markup varies by tenant/theme; pagination
parameters may differ. Adapter fails loud on unexpected non-200 listing pages.
"""

from __future__ import annotations
from .base import USER_AGENT

import html as html_mod
import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

from .base import BoardAdapter, JobRecord, make_global_id, make_uuid, now_iso
from .board_config import BoardConfig
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

BASE_URL = "https://jobs.jobvite.com"
DEFAULT_GAP_S = 2.0

_EMPLOYMENT_MAP = {
    "full-time": "FULL_TIME", "full_time": "FULL_TIME", "full time": "FULL_TIME",
    "part-time": "PART_TIME", "part_time": "PART_TIME", "part time": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "temporary": "TEMPORARY",
    "intern": "INTERN", "internship": "INTERN",
}

CONSUMED_KEYS = {
    "jobId", "requisitionId", "title", "description", "detailUrl", "applyUrl",
    "location", "city", "state", "country", "category", "department", "jobType",
    "employmentType", "date", "postedDate", "datePosted", "remote", "workplaceType",
    "companyName", "jobLink",
}


class JobviteError(RuntimeError):
    """A Jobvite board could not be read."""


def _norm_space(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", html_mod.unescape(v)).strip()
    return t or None


def _html_to_text(v: Any) -> str:
    if not isinstance(v, str) or not v.strip():
        return ""
    t = re.sub(r"<[^>]+>", " ", html_mod.unescape(v))
    return re.sub(r"\s+", " ", t).strip()


def _normalize_posted_at(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return s
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$", s)
    if m:
        tz = m.group(3)
        if tz is None or tz == "Z" or tz in ("+00:00", "+0000"):
            return f"{m.group(1)}T{m.group(2)}Z"
        tz_norm = tz
        if re.fullmatch(r"[+-]\d{4}", tz):
            tz_norm = tz[:3] + ":" + tz[3:]
        return f"{m.group(1)}T{m.group(2)}{tz_norm}"
    # MM/DD/YYYY
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if m:
        mm, dd, yy = int(m.group(1)), int(m.group(2)), m.group(3)
        return f"{yy}-{mm:02d}-{dd:02d}"
    return s


def _map_employment(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    k = value.strip().lower().replace("_", "-").replace(" ", "-")
    return _EMPLOYMENT_MAP.get(k) or _EMPLOYMENT_MAP.get(value.strip().lower())


def _extract_jsonld_objects(html: str) -> List[Dict[str, Any]]:
    objs: List[Dict[str, Any]] = []
    for m in re.finditer(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', html, re.I | re.S):
        raw = m.group(1).strip()
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        stack = [data]
        while stack:
            cur = stack.pop()
            if isinstance(cur, list):
                stack.extend(cur)
            elif isinstance(cur, dict):
                if cur.get("@type") == "JobPosting" or (isinstance(cur.get("@type"), list) and "JobPosting" in cur.get("@type")):
                    objs.append(cur)
                if isinstance(cur.get("@graph"), list):
                    stack.extend(cur["@graph"])
    return objs


def _location_from_jsonld(loc: Any) -> Tuple[str, Optional[str]]:
    if isinstance(loc, list):
        for item in loc:
            t, c = _location_from_jsonld(item)
            if t:
                return t, c
        return "", None
    if not isinstance(loc, dict):
        if isinstance(loc, str):
            return loc.strip(), None
        return "", None
    addr = loc.get("address")
    if isinstance(addr, dict):
        parts = [addr.get(k) for k in ("addressLocality", "addressRegion", "addressCountry")]
        text = ", ".join([str(p).strip() for p in parts if isinstance(p, str) and p.strip()])
        country = addr.get("addressCountry")
        if isinstance(country, dict):
            country = country.get("name")
        country_iso = country.strip().upper() if isinstance(country, str) and len(country.strip()) == 2 else None
        return text, country_iso
    return (_norm_space(loc.get("name")) or ""), None


def parse_listing_links(html: str, base: str) -> List[Dict[str, str]]:
    """Extract job links from a Jobvite listing HTML."""
    out: List[Dict[str, str]] = []
    seen = set()
    # Common patterns: /{slug}/job/{jobId} or full URL
    for m in re.finditer(r'href=["\']([^"\']*/job/([A-Za-z0-9_-]+)[^"\']*)["\']', html, re.I):
        href = html_mod.unescape(m.group(1).strip())
        job_id = m.group(2).strip()
        if not job_id or job_id in seen:
            continue
        # try to get title near the link
        title = ""
        # look ahead for text in same tag context
        seen.add(job_id)
        out.append({"id": job_id, "url": urljoin(base, href), "title": title})
    # fallback: JSON blobs embedded in page
    for m in re.finditer(r'"jobId"\s*:\s*"([^"]+)"', html):
        job_id = m.group(1).strip()
        if not job_id or job_id in seen:
            continue
        seen.add(job_id)
        out.append({"id": job_id, "url": f"{base}/job/{job_id}", "title": ""})
    return out


def parse_listing_page_meta(html: str) -> Dict[str, Any]:
    """Best-effort parse of title/location from listing cards."""
    meta: Dict[str, Dict[str, str]] = {}
    # pattern: link then title/location nearby
    for m in re.finditer(r'href=["\']([^"\']*/job/([A-Za-z0-9_-]+)[^"\']*)["\'][^>]*>(.*?)</a>', html, re.I | re.S):
        job_id = m.group(2).strip()
        title = _norm_space(re.sub(r"<[^>]+>", " ", m.group(3))) or ""
        if job_id and title:
            meta.setdefault(job_id, {})["title"] = title
    return meta


@register
class JobviteAdapter(BoardAdapter):
    provider_name = "jobvite"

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
        return host == "jobs.jobvite.com" or host == "jobvite.com" or host.endswith(".jobvite.com")

    @staticmethod
    def _resolve_base(slug: str) -> Tuple[str, str]:
        """Return (base_url, company_slug)."""
        s = (slug or "").strip()
        if not s:
            raise JobviteError("empty jobvite slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise JobviteError(f"not a usable jobvite URL: {slug!r}")
            base = f"{p.scheme}://{p.netloc}"
            parts = [x for x in (p.path or "").split("/") if x]
            company = parts[0] if parts else ""
            if not company:
                raise JobviteError(f"jobvite URL missing company slug: {slug!r}")
            return base, company
        if "/" in s or " " in s:
            raise JobviteError(f"jobvite slug must be a bare company slug or full URL: {slug!r}")
        return BASE_URL, s

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        board_config: Optional[BoardConfig] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        base, company = self._resolve_base(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "company": company, "items": 0, "pages": 0, "errors": []}

        # try paginated listing
        records: List[JobRecord] = []
        seen: set = set()
        page = 1
        while True:
            listing_url = f"{base}/{company}/search?page={page}"
            rl.wait()
            status, raw, _headers = _run_fetch(
                listing_url, transport, retry, limiter,
                headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
            )
            if page == 1 and status in (404, 410):
                raise JobviteError(f"jobvite board not found: {listing_url} (HTTP {status})")
            if status != 200:
                if page == 1:
                    raise JobviteError(f"jobvite listing HTTP {status} for {listing_url}")
                # fail-loud on later-page errors
                raise JobviteError(f"jobvite listing page {page} HTTP {status} for {listing_url}")
            self.last_board["pages"] += 1
            html = raw.decode("utf-8", errors="replace")
            links = parse_listing_links(html, f"{base}/{company}")
            meta = parse_listing_page_meta(html)
            if not links:
                break

            new_found = 0
            for link in links:
                if link["id"] in seen:
                    continue
                seen.add(link["id"])
                new_found += 1
                if limit is not None and len(records) >= limit:
                    break
                title_hint = (meta.get(link["id"]) or {}).get("title") or link.get("title") or ""
                detail = None
                if include_details:
                    rl.wait()
                    d_status, d_raw, _ = _run_fetch(
                        link["url"], transport, retry, limiter,
                        headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
                    )
                    if d_status == 200:
                        detail = d_raw.decode("utf-8", errors="replace")
                    elif d_status in (404, 410):
                        continue  # closed/stale job
                    else:
                        raise JobviteError(f"jobvite detail HTTP {d_status} for {link['url']}")
                rec = self._record(link, detail, base, company, title_hint=title_hint, board_config=board_config)
                if rec is None:
                    continue
                records.append(rec)

            if limit is not None and len(records) >= limit:
                break
            # stop if page produced no new jobs
            if new_found == 0:
                break
            # heuristic: no "next" marker and small page => stop
            if f"page={page+1}" not in html and "next" not in html.lower():
                break
            page += 1
            if page > 200:
                raise JobviteError(f"jobvite pagination exceeded safety limit for {company}")

        self.last_board["items"] = len(records)
        return records

    def _record(self, link: Dict[str, str], detail_html: Optional[str], base: str, company: str,
                *, title_hint: str = "", board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        ats_id = str(link.get("id") or "").strip()
        if not ats_id:
            return None
        url = link.get("url") or f"{base}/{company}/job/{ats_id}"
        title = _norm_space(title_hint) or ""
        description = ""
        location = ""
        country_iso = None
        employment_type = None
        posted_at = None
        apply_url = None
        is_remote = None
        department = None
        raw_payload: Dict[str, Any] = {"jobId": ats_id, "url": url, "companySlug": company}

        if detail_html:
            objs = _extract_jsonld_objects(detail_html)
            if objs:
                jd = objs[0]
                raw_payload.update({k: v for k, v in jd.items() if k != "@context"})
                title = title or _norm_space(jd.get("title")) or ""
                desc = jd.get("description")
                if isinstance(desc, str) and desc.strip():
                    description = _html_to_text(desc)[:25000]
                posted_at = _normalize_posted_at(jd.get("datePosted"))
                employment_type = _map_employment(jd.get("employmentType"))
                loc_text, country_iso = _location_from_jsonld(jd.get("jobLocation"))
                if loc_text:
                    location = loc_text
                emp = jd.get("employmentType")
                if isinstance(emp, str) and "telecommute" in emp.lower():
                    is_remote = True
                elif isinstance(emp, list) and any(isinstance(x, str) and "telecommute" in x.lower() for x in emp):
                    is_remote = True
            # fallback title from <title> or h1
            if not title:
                m = re.search(r"<h1[^>]*>(.*?)</h1>", detail_html, re.I | re.S)
                if m:
                    title = _norm_space(re.sub(r"<[^>]+>", " ", m.group(1))) or ""
            if not description:
                # meta description
                m = re.search(r'name=["\']description["\']\s+content=["\'](.*?)["\']', detail_html, re.I | re.S)
                if m:
                    description = _norm_space(m.group(1)) or ""
            if not apply_url:
                m = re.search(r'href=["\']([^"\']*/apply/[^"\']+)["\']', detail_html, re.I)
                if m:
                    apply_url = urljoin(url, html_mod.unescape(m.group(1)))

        if not title:
            return None

        company_name = (board_config.name if board_config and board_config.name else None) or company
        gid = make_global_id(self.provider_name, f"{base}/{company}", ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title,
            company=company_name,
            ats_type=self.provider_name,
            location=location,
            country_iso=country_iso,
            description=description,
            is_remote=is_remote,
            employment_type=employment_type,
            department=department,
            posted_at=posted_at,
            apply_url=apply_url,
            raw=json.dumps(raw_payload, ensure_ascii=False),
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="jobvite", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "text/html"},
        )

    return asyncio.run(_go())
