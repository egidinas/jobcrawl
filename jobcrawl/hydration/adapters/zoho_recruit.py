#!/usr/bin/env python3
"""
Zoho Recruit career site adapter.

Public career site:
    GET https://{tenant}.zohorecruit.{tld}/jobs/{portal}

The page carries published jobs (and often text) in hidden inputs like
`<input id="jobs" ... value="...">` and meta in `id="meta"`. Job detail
pages live at /jobs/{portal}/{id}.

Reference contract: kalil0321/ats-scrapers `zoho_recruit.py` (MIT, Copyright
(c) 2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: hidden input names/JSON shape varies by portal theme; we
probe common ids (`jobs`, `meta`, `jobsData`). Some sites require detail
page fetch for full description.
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

DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "id", "Job_Opening_ID", "Posting_Title", "Job_Opening_Name", "Designation",
    "Job_Description", "City", "State", "Country", "Zip_Code", "Remote_Job",
    "Job_Type", "Job_Opening_Type", "Date_Opened", "Date_Closed", "Modified_Time",
    "Work_Experience", "Industry", "Salary", "Salary_Unit", "Number_of_Positions",
    "Publish", "url", "apply_url", "Department", "Required_Skills",
}


class ZohoRecruitError(RuntimeError):
    """A Zoho Recruit board could not be read."""


def _norm_space(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", html_mod.unescape(v)).strip()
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
    # Zoho sometimes uses dd-MMM-yyyy
    return s


def _map_employment(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    k = value.strip().lower()
    if "full" in k:
        return "FULL_TIME"
    if "part" in k:
        return "PART_TIME"
    if "contract" in k or "freelance" in k:
        return "CONTRACT"
    if "temp" in k:
        return "TEMPORARY"
    if "intern" in k:
        return "INTERN"
    return None


def _extract_hidden_json(html: str, input_id: str) -> Any:
    # value can be single or double quoted; content is HTML-escaped JSON
    m = re.search(rf'<input[^>]+id=["\']{re.escape(input_id)}["\'][^>]+value=["\'](.*?)["\']', html, re.I | re.S)
    if not m:
        # try reversed attribute order
        m = re.search(rf'<input[^>]+value=["\'](.*?)["\'][^>]+id=["\']{re.escape(input_id)}["\']', html, re.I | re.S)
    if not m:
        return None
    raw = html_mod.unescape(m.group(1))
    try:
        return json.loads(raw)
    except Exception:
        return None


def _find_jobs(payload: Any) -> List[Dict[str, Any]]:
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if isinstance(payload, dict):
        for k in ("jobs", "data", "openings", "jobOpenings", "result"):
            v = payload.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
    return []


@register
class ZohoRecruitAdapter(BoardAdapter):
    provider_name = "zoho_recruit"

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
        return "zohorecruit." in host or host.endswith(".zohorecruit.com") or host.endswith(".zohorecruit.eu")

    @staticmethod
    def _resolve_base(slug: str) -> Tuple[str, str]:
        """Return (base_url, portal_path_url)."""
        s = (slug or "").strip()
        if not s:
            raise ZohoRecruitError("empty zoho_recruit slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise ZohoRecruitError(f"not a usable zoho recruit URL: {slug!r}")
            base = f"{p.scheme}://{p.netloc}"
            path = p.path if p.path and p.path != "/" else "/jobs/Careers"
            return base, f"{base}{path}"
        # bare tenant: assume .com and Careers portal
        if "/" in s:
            # tenant/portal
            tenant, portal = s.split("/", 1)
            return f"https://{tenant}.zohorecruit.com", f"https://{tenant}.zohorecruit.com/jobs/{portal}"
        return f"https://{s}.zohorecruit.com", f"https://{s}.zohorecruit.com/jobs/Careers"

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
        base, listing_url = self._resolve_base(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "listing_url": listing_url, "items": 0, "errors": []}

        rl.wait()
        status, raw, _headers = _run_fetch(
            listing_url, transport, retry, limiter,
            headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
        )
        if status in (404, 410):
            raise ZohoRecruitError(f"zoho_recruit board not found: {listing_url} (HTTP {status})")
        if status != 200:
            raise ZohoRecruitError(f"zoho_recruit listing HTTP {status} for {listing_url}")
        html = raw.decode("utf-8", errors="replace")

        payload = None
        for key in ("jobs", "jobsData", "jobOpenings", "openings"):
            payload = _extract_hidden_json(html, key)
            if payload is not None:
                break
        jobs = _find_jobs(payload)
        if payload is None:
            # fail loud: page shape changed / unreadable
            raise ZohoRecruitError(f"zoho_recruit could not find jobs JSON in {listing_url}")

        meta = _extract_hidden_json(html, "meta")
        meta_company = None
        if isinstance(meta, dict):
            meta_company = _norm_space(meta.get("company_name") or meta.get("companyName") or meta.get("name"))

        records: List[JobRecord] = []
        seen: set = set()
        for job in jobs:
            if limit is not None and len(records) >= limit:
                break
            rec = self._record(job, base, listing_url, board_config=board_config, meta_company=meta_company)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)

            # detail fetch if description missing and include_details
            if include_details and not rec.description:
                detail_url = rec.url
                rl.wait()
                d_status, d_raw, _ = _run_fetch(
                    detail_url, transport, retry, limiter,
                    headers={"Accept": "text/html,application/xhtml+xml", "User-Agent": USER_AGENT},
                )
                if d_status == 200:
                    d_html = d_raw.decode("utf-8", errors="replace")
                    if re.search(r"no longer available|position has been filled|job is closed", d_html, re.I):
                        continue  # closed/inactive marker
                    # try to extract description block
                    desc = self._extract_detail_description(d_html)
                    if desc:
                        rec.description = desc
                elif d_status in (404, 410):
                    continue  # closed
                else:
                    raise ZohoRecruitError(f"zoho_recruit detail HTTP {d_status} for {detail_url}")
            records.append(rec)
        self.last_board["items"] = len(records)
        return records

    def _extract_detail_description(self, html: str) -> Optional[str]:
        # common containers
        for pat in (r'id=["\']jobDescription["\'][^>]*>(.*?)</div>',
                    r'class=["\'][^"\']*job-description[^"\']*["\'][^>]*>(.*?)</div>'):
            m = re.search(pat, html, re.I | re.S)
            if m:
                txt = re.sub(r"<[^>]+>", " ", html_mod.unescape(m.group(1)))
                txt = re.sub(r"\s+", " ", txt).strip()
                if txt:
                    return txt[:25000]
        return None

    def _record(self, job: Dict[str, Any], base: str, listing_url: str,
                *, board_config: Optional[BoardConfig] = None, meta_company: Optional[str] = None) -> Optional[JobRecord]:
        title = _norm_space(job.get("Posting_Title") or job.get("Job_Opening_Name") or job.get("Designation") or job.get("title"))
        if not title:
            return None
        ats_id = str(job.get("id") or job.get("Job_Opening_ID") or job.get("Job_Opening_Name") or "").strip()
        if not ats_id:
            # fallback from title hash not ideal; skip
            return None

        # URL
        url = job.get("url") or job.get("$url") or job.get("publish_url")
        if isinstance(url, str) and url.strip():
            url = urljoin(base, url.strip())
        else:
            # detail page pattern
            portal = listing_url.rstrip("/").split("/")[-1] or "Careers"
            url = f"{base}/jobs/{portal}/{ats_id}"

        city = _norm_space(job.get("City"))
        state = _norm_space(job.get("State"))
        country = _norm_space(job.get("Country"))
        loc_parts = [p for p in (city, state, country) if p]
        location = ", ".join(loc_parts)
        country_iso = country.upper() if isinstance(country, str) and len(country.strip()) == 2 else None

        remote_val = job.get("Remote_Job")
        is_remote = True if isinstance(remote_val, bool) and remote_val is True else (True if isinstance(remote_val, str) and remote_val.strip().lower() in {"true", "yes", "remote"} else None)

        emp = _map_employment(job.get("Job_Type") or job.get("Job_Opening_Type") or job.get("Employment_Type"))
        desc = job.get("Job_Description")
        description = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html_mod.unescape(desc))).strip()[:25000] if isinstance(desc, str) and desc.strip() else ""

        posted_at = _normalize_posted_at(job.get("Date_Opened") or job.get("Publish_Date") or job.get("created_at"))
        updated_at = _normalize_posted_at(job.get("Modified_Time") or job.get("updated_at"))
        deadline = _normalize_posted_at(job.get("Date_Closed") or job.get("Target_Date"))

        company = (board_config.name if board_config and board_config.name else None) or meta_company or base
        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=location,
            country_iso=country_iso,
            description=description,
            is_remote=is_remote,
            employment_type=emp,
            department=_norm_space(job.get("Department")),
            posted_at=posted_at,
            source_updated_at=updated_at,
            application_deadline=deadline,
            raw=json.dumps(job, ensure_ascii=False),
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="zoho_recruit", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "text/html"},
        )

    return asyncio.run(_go())
