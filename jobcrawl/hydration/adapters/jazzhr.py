#!/usr/bin/env python3
"""
JazzHR (applytojob.com) board adapter.

Public listing page (no JSON API):
    GET https://{slug}.applytojob.com/apply/jobs

All open jobs are rendered in one server-side table (no pagination). Each row
links to /apply/jobs/details/{id} and carries title/department/location.
Detail pages often include schema.org JobPosting JSON-LD (description,
employmentType, datePosted, jobLocation, baseSalary) which we use for
enrichment.

Reference contract: kalil0321/ats-scrapers `jazzhr.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original code (stdlib-only).

[VERIFY] live: some tenants sit behind Cloudflare (403) — we surface that as
an error (no stealth bypass). Detail JSON-LD presence varies by tenant.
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

LISTING_PATH = "/apply/jobs"
DEFAULT_GAP_S = 2.0

_EMPLOYMENT_MAP = {
    "full_time": "FULL_TIME", "full-time": "FULL_TIME", "fulltime": "FULL_TIME",
    "part_time": "PART_TIME", "part-time": "PART_TIME", "parttime": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "temporary": "TEMPORARY",
    "intern": "INTERN", "internship": "INTERN",
}

CONSUMED_KEYS = {
    "id", "title", "url", "apply_url", "department", "location", "city", "state",
    "country", "description", "employmentType", "datePosted", "validThrough",
    "jobLocation", "baseSalary", "hiringOrganization", "directApply", "identifier",
}


class JazzHRError(RuntimeError):
    """A JazzHR board could not be read."""


def _norm_space(s: Any) -> Optional[str]:
    if not isinstance(s, str):
        return None
    t = re.sub(r"\s+", " ", html_mod.unescape(s)).strip()
    return t or None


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
    return s


def _map_employment(value: Any) -> Optional[str]:
    if isinstance(value, list):
        for v in value:
            mapped = _map_employment(v)
            if mapped:
                return mapped
        return None
    if not isinstance(value, str):
        return None
    k = value.strip().lower().replace(" ", "_")
    return _EMPLOYMENT_MAP.get(k) or _EMPLOYMENT_MAP.get(k.replace("_", "-"))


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
        # join first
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
    name = loc.get("name")
    return (name.strip() if isinstance(name, str) else ""), None


def _salary_from_jsonld(base_salary: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if not isinstance(base_salary, dict):
        return out
    currency = base_salary.get("currency")
    if isinstance(currency, str) and currency.strip():
        out["salary_currency"] = currency.strip().upper()
    value = base_salary.get("value")
    if isinstance(value, dict):
        for src, dst in (("minValue", "salary_min"), ("maxValue", "salary_max")):
            v = value.get(src)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[dst] = float(v)
        unit = value.get("unitText")
        if isinstance(unit, str) and unit.strip():
            out["salary_period"] = unit.strip().lower()
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        out["salary_min"] = float(value)
        out["salary_max"] = float(value)
    return out


def parse_listing(html: str, base: str) -> List[Dict[str, str]]:
    """Parse JazzHR listing rows (stdlib regex; tolerant)."""
    rows: List[Dict[str, str]] = []
    # capture row blocks with job link
    for m in re.finditer(r'<a[^>]+class="[^"]*job_title_link[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>(.*?)(?=<a[^>]+class="[^"]*job_title_link|</table>|</body>)', html, re.I | re.S):
        href = html_mod.unescape(m.group(1).strip())
        title = _norm_space(re.sub(r"<[^>]+>", " ", m.group(2))) or ""
        tail = m.group(3)
        dep = None
        loc = None
        dep_m = re.search(r'class="[^"]*resumator_department[^"]*"[^>]*>(.*?)<', tail, re.I | re.S)
        if dep_m:
            dep = _norm_space(re.sub(r"<[^>]+>", " ", dep_m.group(1)))
        # location is often in next td; grab first plain td-like text after dept block
        loc_m = re.search(r'</td>\s*<td[^>]*>(.*?)</td>', tail, re.I | re.S)
        if loc_m:
            loc = _norm_space(re.sub(r"<[^>]+>", " ", loc_m.group(1)))
        job_id = None
        id_m = re.search(r"/apply/jobs/details/([^?/#\"']+)", href)
        if id_m:
            job_id = id_m.group(1).strip()
        if not job_id:
            continue
        rows.append({
            "id": job_id,
            "title": title,
            "url": urljoin(base, href),
            "department": dep or "",
            "location": loc or "",
        })
    # de-dup by id preserving order
    seen = set()
    out = []
    for r in rows:
        if r["id"] in seen:
            continue
        seen.add(r["id"])
        out.append(r)
    return out


@register
class JazzHRAdapter(BoardAdapter):
    provider_name = "jazzhr"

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
        return host == "applytojob.com" or host.endswith(".applytojob.com")

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise JazzHRError("empty jazzhr slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise JazzHRError(f"not a usable jazzhr URL: {slug!r}")
            return f"{p.scheme}://{p.netloc}"
        if "/" in s or "." in s:
            raise JazzHRError(f"jazzhr slug must be a bare tenant name or full URL: {slug!r}")
        return f"https://{s}.applytojob.com"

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
        base = self._resolve_base(slug)
        listing_url = f"{base}{LISTING_PATH}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "items": 0, "details": 0, "errors": []}

        rl.wait()
        status, raw, _headers = _run_fetch(
            listing_url, transport, retry, limiter,
            headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
        )
        if status in (404, 410):
            raise JazzHRError(f"jazzhr board not found: {base} (HTTP {status})")
        if status != 200:
            raise JazzHRError(f"jazzhr listing HTTP {status} for {listing_url}")
        html = raw.decode("utf-8", errors="replace")
        rows = parse_listing(html, base)

        records: List[JobRecord] = []
        seen: set = set()
        for row in rows:
            if limit is not None and len(records) >= limit:
                break
            if row["id"] in seen:
                continue
            seen.add(row["id"])
            detail = None
            if include_details:
                rl.wait()
                d_status, d_raw, _ = _run_fetch(
                    row["url"], transport, retry, limiter,
                    headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
                )
                if d_status == 200:
                    detail = d_raw.decode("utf-8", errors="replace")
                    self.last_board["details"] += 1
                elif d_status in (404, 410):
                    # job removed between listing and detail; skip stale row
                    continue
                else:
                    # fail-loud on detail error (not a later page, but an unexpected fetch failure)
                    raise JazzHRError(f"jazzhr detail HTTP {d_status} for {row['url']}")
            rec = self._record(row, detail, base, board_config=board_config)
            if rec is None:
                continue
            records.append(rec)
        self.last_board["items"] = len(records)
        return records

    def _record(self, row: Dict[str, str], detail_html: Optional[str], base: str,
                *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        title = row.get("title") or ""
        if not title.strip():
            return None
        ats_id = str(row.get("id") or "").strip()
        if not ats_id:
            return None

        description = ""
        posted_at = None
        employment_type = None
        location = row.get("location") or ""
        country_iso = None
        salary: Dict[str, Any] = {}
        apply_url = row.get("url")
        raw_payload: Dict[str, Any] = dict(row)

        if detail_html:
            objs = _extract_jsonld_objects(detail_html)
            if objs:
                jd = objs[0]
                raw_payload["_jsonld"] = jd
                desc = jd.get("description")
                if isinstance(desc, str) and desc.strip():
                    description = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html_mod.unescape(desc))).strip()[:25000]
                posted_at = _normalize_posted_at(jd.get("datePosted"))
                employment_type = _map_employment(jd.get("employmentType"))
                loc_text, country_iso = _location_from_jsonld(jd.get("jobLocation"))
                if loc_text:
                    location = loc_text
                salary = _salary_from_jsonld(jd.get("baseSalary"))
                # explicit remote only if employmentType contains TELECOMMUTE (schema.org)
                emp = jd.get("employmentType")
                is_remote = True if (isinstance(emp, str) and "telecommute" in emp.lower()) or (isinstance(emp, list) and any(isinstance(x, str) and "telecommute" in x.lower() for x in emp)) else None
            else:
                is_remote = None
        else:
            is_remote = None

        company = (board_config.name if board_config and board_config.name else None) or base
        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=row.get("url") or f"{base}{LISTING_PATH}",
            title=title.strip(),
            company=company,
            ats_type=self.provider_name,
            location=location,
            country_iso=country_iso,
            description=description,
            is_remote=is_remote,
            employment_type=employment_type,
            department=row.get("department") or None,
            posted_at=posted_at,
            apply_url=apply_url,
            salary_min=salary.get("salary_min"),
            salary_max=salary.get("salary_max"),
            salary_currency=salary.get("salary_currency"),
            salary_period=salary.get("salary_period"),
            raw=json.dumps(raw_payload, ensure_ascii=False),
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="jazzhr", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "text/html"},
        )

    return asyncio.run(_go())
