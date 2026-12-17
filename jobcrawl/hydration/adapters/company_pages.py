#!/usr/bin/env python3
"""
Company-pages (ATS-direct employer-watchlist) adapter — Greenhouse / Lever /
SmartRecruiters / Oracle HCM, with the extraction alpha ported from the
kalil0321/ats-scrapers audit (MIT, Copyright (c) 2026 Kalil Bouzigues —
re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md).

Pattern from a provider audit: a
user-curated watchlist (employer -> {ats, board_token}) of STATIC seeded
sources, fetched ATS-direct with an honest identifying User-Agent.

Alpha ported this pass (was: thin [VERIFY] stubs):

  GREENHOUSE — the public board API with the full-description flag:
      GET https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true
    * `content=true` inflates the response with full job descriptions
      (~5x size, but it removes per-job detail fetches);
    * `content` is double-encoded on the public API: unescape ONCE and KEEP
      the HTML tags (stripping them collapses paragraph/bullet structure);
    * `first_published` -> posted_at (fallback `updated_at`);
      `updated_at` -> source_updated_at;
    * `requisition_id` is sometimes a placeholder ("See Opening ID", "TBD",
      "n/a", "tba") — placeholder-filtered via canonical45;
    * a taken-down posting answers 404 {"error": "Job not found"} on the
      detail endpoint (no closed marker exists).
  SMARTRECRUITERS — offset pagination + the detail API:
      GET https://api.smartrecruiters.com/v1/companies/{token}/postings?limit=100&offset=N
      GET .../postings/{id}
    * the LIST carries title/location/department/typeOfEmployment but NOT
      the description; the DETAIL adds `jobAd.sections` (jobDescription /
      qualifications / additionalInformation / companyDescription), `applyUrl`;
    * a CLOSED posting still answers 200 on the detail with `"active": false`
      -> rows are marked `is_stale` (never silently dropped);
    * a posting of ANOTHER company answers 400 `ILLEGAL_ARGUMENT` — the
      probe+verify company check (wrong_company fixture lesson);
    * `location.remote` / `location.hybrid` are explicit bools (explicit-only
      is_remote/workplace_type); legacy `country == "remote"` still maps;
    * `typeOfEmployment.id` is the canonical enum; `refNumber` ->
      requisition_id; `releasedDate` -> posted_at; listing is newest-first.
  ORACLE HCM — the real requisition endpoints (the old stub's host guess was
    close; the endpoint+finder params are confirmed by the alpha):
      GET {base}/hcmRestApi/resources/latest/recruitingCEJobRequisitions
          ?onlyData=true&limit=200&offset=N&finder=findReqs;siteNumber={site}
      GET {base}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails
          ?finder=ById;Id={id}   (ExternalDescriptionStr = full description)
    EXPERIMENTAL upstream (the envelope path varies per tenant) — detail
    enrichment is best-effort, listing rows always stand.
  LEVER — unchanged (`?mode=json` already carries full descriptions).

Invariants kept: global_id vs requisition_id separation, byte-for-byte raw
(the listing item / detail payload as served), explicit-only is_remote,
placeholder-filtered requisitions, detail failures are non-fatal (a blocked
single posting never discards the listing row), walk status on `last_board`.

Live runs: `python3 adapters/live_runner.py --provider company_pages --slug <token-or-url> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse, parse_qs

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# ---------------------------------------------------------------------------
# Watchlist entry
# ---------------------------------------------------------------------------


class WatchlistEntry:
    """One employer -> ATS board mapping (a STATIC seeded source)."""

    def __init__(self, employer: str, ats: str, board_token: str, careers_url: str = ""):
        self.employer = employer
        self.ats = ats            # greenhouse | lever | smartrecruiters | oracle_hcm
        self.board_token = board_token
        self.careers_url = careers_url

    @property
    def key(self) -> str:
        return f"{self.ats}:{self.board_token}"


# ---------------------------------------------------------------------------
# ATS routing for company-pages tokens
# ---------------------------------------------------------------------------

_SEEDED_PATTERNS = [
    ("greenhouse", ("job-boards.greenhouse.io", "boards.greenhouse.io", "greenhouse.io/",
                    "boards-api.greenhouse.io")),
    ("lever", ("jobs.lever.co", "lever.co/")),
    ("smartrecruiters", ("api.smartrecruiters.com", "smartrecruiters.com/")),
    ("oracle_hcm", ("oraclecloud.com", ".hcmUI/CandidateExperience")),
]


def resolve_ats(careers_url: str) -> Optional[str]:
    """Classify a careers URL to an ATS name from the seeded patterns."""
    u = (careers_url or "").lower()
    for ats, needles in _SEEDED_PATTERNS:
        if any(n in u for n in needles):
            return ats
    return None


def _token_from_url(url: str, ats: Optional[str]) -> Optional[str]:
    """Extract board token from a careers/board URL for supported ATS types."""
    try:
        parsed = urlparse((url or "").strip())
    except Exception:
        return None
    parts = [p for p in (parsed.path or "").split("/") if p.strip()]
    host = (parsed.hostname or "").lower()
    if not parts:
        return None
    if ats == "greenhouse" or "greenhouse.io" in host:
        # /isaraerospace or /embed/job_board?for=isaraerospace
        if "for" in (parsed.query or ""):
            m = re.search(r"(?:^|[?&])for=([^&]+)", parsed.query)
            if m:
                return m.group(1).strip()
        return parts[-1]
    if ats == "smartrecruiters" or "smartrecruiters.com" in host:
        # /ASML1 or /companies/ASML1
        if "companies" in parts:
            i = parts.index("companies")
            if i + 1 < len(parts):
                return parts[i + 1]
        return parts[-1]
    if ats == "lever" or "lever.co" in host:
        return parts[0]
    return parts[-1]


# ---------------------------------------------------------------------------
# Endpoint templates + pagination constants (alpha-confirmed)
# ---------------------------------------------------------------------------

GH_LIST = "https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true"
GH_DETAIL = "https://boards-api.greenhouse.io/v1/boards/{token}/jobs/{job_id}"
LEVER_LIST = "https://api.lever.co/v0/postings/{token}?mode=json"
SR_LIST = "https://api.smartrecruiters.com/v1/companies/{token}/postings"
SR_DETAIL = "https://api.smartrecruiters.com/v1/companies/{token}/postings/{posting_id}"
ORACLE_REQS = ("{base}/hcmRestApi/resources/latest/recruitingCEJobRequisitions"
               "?onlyData=true&limit={limit}&offset={offset}&finder=findReqs;siteNumber={site}")
ORACLE_DETAIL = ("{base}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails"
                 "?finder=ById;Id={posting_id}")
ORACLE_FALLBACK_BASE = "https://eigx.fa.us2.oraclecloud.com"

SR_PAGE_LIMIT = 100
ORACLE_PAGE_LIMIT = 200
MAX_LIST_PAGES = 50          # runaway guard (50 pages = 5,000 SR / 10,000 Oracle)
DEFAULT_GAP_S = 2.0
_DESCRIPTION_CAP = 25_000

# Greenhouse requisition placeholders (alpha lesson): only keep real ids.
_REQ_PLACEHOLDERS = frozenset({"see opening id", "tbd", "n/a", "tba", "none", ""})

# SmartRecruiters typeOfEmployment.id -> canonical enum.
_SR_EMPLOYMENT_MAP = {
    "permanent": "FULL_TIME", "regular": "FULL_TIME",
    "full-time": "FULL_TIME", "fulltime": "FULL_TIME", "full_time": "FULL_TIME",
    "part-time": "PART_TIME", "parttime": "PART_TIME", "part_time": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "freelance": "CONTRACT",
    "fixed-term": "CONTRACT", "fixed_term": "CONTRACT",
    "intern": "INTERN", "internship": "INTERN", "trainee": "INTERN", "apprentice": "INTERN",
    "temporary": "TEMPORARY", "seasonal": "TEMPORARY", "casual": "TEMPORARY",
}

_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def _is_real_requisition(value: Any) -> Optional[str]:
    if value is None:
        return None
    s = str(value).strip()
    if not s or s.lower() in _REQ_PLACEHOLDERS:
        return None
    return s


def _parse_iso(value: Any) -> Optional[str]:
    """Plain ISO passthrough (no tz coercion); None when unparseable."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return value.strip()


# ---------------------------------------------------------------------------
# Sub-adapter record mappers
# ---------------------------------------------------------------------------


def map_greenhouse(item: Dict[str, Any], raw: str, employer: str, token: str = "") -> Optional[JobRecord]:
    """Greenhouse boards-api item (content=true) -> JobRecord."""
    from .base import make_global_id, make_uuid, now_iso

    source_id = str(item.get("id") or item.get("absolute_url") or "")
    if not source_id:
        return None
    title = item.get("title")
    title = title.strip() if isinstance(title, str) and title.strip() else None
    if not title:
        return None

    # content is double-encoded on the public API: unescape ONCE, KEEP tags.
    content = item.get("content")
    description = ""
    if isinstance(content, str) and content.strip():
        description = html_mod.unescape(content).strip()[:_DESCRIPTION_CAP]

    loc = item.get("location")
    loc_name = loc.get("name") if isinstance(loc, dict) else (loc if isinstance(loc, str) else None)

    departments = item.get("departments") or []
    dept = next((d.get("name") for d in departments
                 if isinstance(d, dict) and d.get("name")), None)

    gid = make_global_id("greenhouse", token or employer, source_id)
    ts = now_iso()
    return JobRecord(
        global_id=gid,
        uuid=make_uuid("greenhouse", gid, ts),
        ats_id=source_id,
        requisition_id=_is_real_requisition(item.get("requisition_id")),
        url=item.get("absolute_url") or item.get("hosted_url") or "",
        title=title,
        company=(item.get("company_name") if isinstance(item.get("company_name"), str) and item["company_name"].strip()
                 else (employer or token)),
        ats_type="greenhouse",
        location=loc_name or "",
        department=dept,
        description=description,
        posted_at=_parse_iso(item.get("first_published")) or _parse_iso(item.get("updated_at")),
        source_updated_at=_parse_iso(item.get("updated_at")),
        is_remote=_explicit_remote(item),   # EXPLICIT-ONLY (public API has no remote flag)
        raw=raw,
        fetched_at=ts,
    )


def map_lever(item: Dict[str, Any], raw: str, employer: str, token: str = "") -> Optional[JobRecord]:
    """Lever job-postings API item -> JobRecord (mode=json carries descriptions)."""
    from .base import make_global_id, make_uuid, now_iso

    source_id = str(item.get("id") or "")
    if not source_id:
        return None
    title = item.get("text") or ""
    cat = item.get("categories") or {}
    loc = ""
    if isinstance(cat, dict):
        loc = cat.get("location") or ""
    workplace = item.get("workplaceAddresses") or []
    if isinstance(workplace, list) and workplace and isinstance(workplace[0], dict):
        addr = workplace[0].get("address")
        if isinstance(addr, dict):
            loc = loc or addr.get("location", "")

    gid = make_global_id("lever", token or employer, source_id)
    ts = now_iso()
    return JobRecord(
        global_id=gid,
        uuid=make_uuid("lever", gid, ts),
        ats_id=source_id,
        requisition_id=source_id,
        url=item.get("hostedUrl") or "",
        title=title,
        company=employer or token,
        ats_type="lever",
        location=str(loc),
        description=item.get("description") or item.get("descriptionPlain") or "",
        commitment=(item.get("commitment") or None),
        is_remote=_explicit_remote(item),
        raw=raw,
        fetched_at=ts,
    )


def map_smartrecruiters(item: Dict[str, Any], raw: str, employer: str, token: str = "") -> Optional[JobRecord]:
    """SmartRecruiters LISTING item -> JobRecord (thin; details fill the rest)."""
    from .base import make_global_id, make_uuid, now_iso

    source_id = str(item.get("id") or "")
    if not source_id:
        return None
    title = item.get("name")
    title = title.strip() if isinstance(title, str) and title.strip() else None
    if not title:
        return None

    loc_obj = item.get("location") if isinstance(item.get("location"), dict) else {}
    parts = [str(loc_obj[k]).strip() for k in ("city", "region", "country")
             if isinstance(loc_obj.get(k), str) and loc_obj[k].strip()
             and loc_obj.get(k).strip().lower() != "remote"]
    loc = ", ".join(parts)

    # EXPLICIT-ONLY remote: location.remote bool, else legacy country=="remote".
    is_remote: Optional[bool] = None
    workplace_type: Optional[str] = None
    remote_flag = loc_obj.get("remote")
    hybrid_flag = loc_obj.get("hybrid")
    if isinstance(remote_flag, bool):
        is_remote = remote_flag
        if hybrid_flag is True:
            workplace_type = "hybrid"
        elif remote_flag:
            workplace_type = "remote"
        elif hybrid_flag is False:
            workplace_type = "onsite"
    elif loc_obj.get("country") == "remote":
        is_remote, workplace_type = True, "remote"
    if is_remote is None:
        is_remote = _explicit_remote(item)

    # typeOfEmployment {id, label}: id is the canonical enum.
    type_obj = item.get("typeOfEmployment") if isinstance(item.get("typeOfEmployment"), dict) else {}
    emp_id = type_obj.get("id")
    emp_label = type_obj.get("label")
    employment_type = None
    for cand in (emp_id, emp_label):
        if isinstance(cand, str) and cand.strip():
            norm = cand.strip().lower().replace("-", "_").replace(" ", "_")
            if norm in _SR_EMPLOYMENT_MAP:
                employment_type = _SR_EMPLOYMENT_MAP[norm]
                break
            for needle, mapped in _SR_EMPLOYMENT_MAP.items():
                if needle in norm:
                    employment_type = mapped
                    break
        if employment_type:
            break
    commitment = emp_label.strip() if isinstance(emp_label, str) and emp_label.strip() else (
        emp_id.strip() if isinstance(emp_id, str) and emp_id.strip() else None)

    dept = item.get("department") if isinstance(item.get("department"), dict) else {}
    function = item.get("function") if isinstance(item.get("function"), dict) else {}
    department = dept.get("label") if isinstance(dept.get("label"), str) else None
    team = function.get("label") if isinstance(function.get("label"), str) else None
    if not department and team:
        department, team = team, None  # function is the closest "team" signal (~65% of rows have no dept)

    gid = make_global_id("smartrecruiters", token or employer, source_id)
    ts = now_iso()
    return JobRecord(
        global_id=gid,
        uuid=make_uuid("smartrecruiters", gid, ts),
        ats_id=source_id,
        requisition_id=_is_real_requisition(item.get("refNumber")),
        url=f"https://jobs.smartrecruiters.com/{token or employer}/{source_id}",
        title=title,
        company=employer or token,
        ats_type="smartrecruiters",
        location=loc,
        department=department,
        team=team,
        employment_type=employment_type,
        commitment=commitment,
        is_remote=is_remote,
        workplace_type=workplace_type,
        posted_at=_parse_iso(item.get("releasedDate")),
        raw=raw,
        fetched_at=ts,
    )


def map_oracle_hcm(item: Dict[str, Any], raw: str, employer: str, token: str = "") -> Optional[JobRecord]:
    """Oracle HCM (Oracle Cloud) requisition item -> JobRecord.

    EXPERIMENTAL upstream: the `requisitionList` envelope path and field
    names vary per tenant; detail enrichment is best-effort.
    """
    from .base import make_global_id, make_uuid, now_iso

    source_id = str(item.get("Id") or item.get("id") or item.get("name") or "")
    if not source_id:
        return None
    title = item.get("title") or item.get("Name") or ""
    loc = item.get("PrimaryLocation") or item.get("primaryLocation") or ""

    gid = make_global_id("oracle_hcm", token or employer, source_id)
    ts = now_iso()
    return JobRecord(
        global_id=gid,
        uuid=make_uuid("oracle_hcm", gid, ts),
        ats_id=source_id,
        requisition_id=_is_real_requisition(item.get("RequisitionNumber") or item.get("requisitionNumber")),
        url=item.get("ApplyUrl") or item.get("applyUrl") or "",
        title=title,
        company=employer or token,
        ats_type="oracle_hcm",
        location=str(loc),
        # Description chain: full Description first, then the listing's
        # ShortDescriptionStr — which is only a SUMMARY: the detail's
        # ExternalDescriptionStr REPLACES it when present (alpha lesson).
        description=(item.get("Description") or item.get("description")
                     or item.get("ShortDescriptionStr") or ""),
        posted_at=_parse_iso(item.get("PostedDate") or item.get("postedDate")),
        is_remote=_explicit_remote(item),
        raw=raw,
        fetched_at=ts,
    )


_MAPS = {
    "greenhouse": map_greenhouse,
    "lever": map_lever,
    "smartrecruiters": map_smartrecruiters,
    "oracle_hcm": map_oracle_hcm,
}


def _explicit_remote(item: Dict[str, Any]) -> Optional[bool]:
    """EXPLICIT-ONLY is_remote extraction across ATS field-name variants."""
    for k in ("isRemote", "is_remote", "remote", "telecommuting"):
        if k in item:
            v = item[k]
            if isinstance(v, bool):
                return v
            if isinstance(v, str) and v.lower() in ("true", "yes", "remote"):
                return True
    return None


# ---------------------------------------------------------------------------
# The adapter
# ---------------------------------------------------------------------------


@register
class CompanyPagesAdapter(BoardAdapter):
    """ATS-direct employer-watchlist adapter (watchlist + auto-route)."""

    provider_name = "company_pages"

    # Optional injected watchlist: {board_token: WatchlistEntry}
    watchlist: Dict[str, WatchlistEntry] = {}

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        """True for URLs matching a seeded ATS-direct board pattern."""
        return resolve_ats(url) is not None

    default_ats: Optional[str] = None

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
        """Fetch a watchlist board: listing (paginated where the API is) + details.

        Routes the token via the watchlist or `resolve_ats(slug)`. Detail
        failures are non-fatal; closed postings mark `is_stale` (rows are
        never silently dropped). Walk status lands on `self.last_board`.
        """
        entry = self.watchlist.get(slug)
        ats = entry.ats if entry else resolve_ats(slug)
        token = entry.board_token if entry else slug
        # allow URL-as-slug / token extraction and provider-default ATS
        if (not ats or ats not in _MAPS) and isinstance(slug, str) and slug.lower().startswith("http"):
            ats = ats or resolve_ats(slug)
            token = _token_from_url(slug, ats) or token
        if (not ats or ats not in _MAPS) and getattr(self, "default_ats", None) in _MAPS:
            ats = self.default_ats
        if not ats or ats not in _MAPS:
            return []  # unknown / unsupported ATS token
        # if slug looked like URL but token still URL, try to extract token
        if isinstance(token, str) and token.lower().startswith("http"):
            token = _token_from_url(token, ats) or token
        employer = entry.employer if entry else ""
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)

        self.last_board = {"ats": ats, "token": token, "pages": 0, "items": 0,
                           "details_read": 0, "closed": 0, "list_truncated": False,
                           "errors": []}

        mapper = _MAPS[ats]
        records: List[JobRecord] = []
        try:
            if ats == "smartrecruiters":
                records = self._sr_listing(token, mapper, employer, rl, transport, retry, limiter, limit)
            elif ats == "oracle_hcm":
                records = self._oracle_listing(token, mapper, employer, rl, transport, retry, limiter, limit)
            else:
                records = self._single_listing(ats, token, mapper, employer, rl, transport, retry, limiter)
        except Exception as exc:  # listing-level failure: surface, return what we have
            self.last_board["errors"].append(str(exc))

        if include_details and records:
            self._details(ats, token, records, rl, transport, retry, limiter)

        if limit is not None and len(records) > limit:
            self.last_board["list_truncated"] = True  # intentional early stop, never silent
            records = records[:limit]
        self.last_board["items"] = len(records)
        return records

    # --- listing passes -------------------------------------------------------

    def _single_listing(self, ats: str, token: str, mapper, employer: str,
                        rl: MinGapRateLimiter, transport, retry, limiter) -> List[JobRecord]:
        """Greenhouse (content=true, single response) / Lever (single response)."""
        url = GH_LIST.format(token=token) if ats == "greenhouse" else LEVER_LIST.format(token=token)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(url, ats, transport, retry, limiter)
        self.last_board["pages"] += 1
        if status != 200:
            self.last_board["errors"].append(f"listing HTTP {status}")
            return []
        try:
            data = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            self.last_board["errors"].append("listing non-JSON")
            return []
        items = _extract_items(ats, data)
        records = []
        for item in items:
            if not isinstance(item, dict):
                continue
            rec = mapper(item, json.dumps(item, ensure_ascii=False), employer, token)
            if rec is not None:
                records.append(rec)
        return records

    def _sr_listing(self, token: str, mapper, employer: str, rl: MinGapRateLimiter,
                    transport, retry, limiter, limit: Optional[int]) -> List[JobRecord]:
        """SmartRecruiters offset pagination (limit=100, newest-first)."""
        records: List[JobRecord] = []
        offset = 0
        for _page in range(MAX_LIST_PAGES):
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            url = f"{SR_LIST.format(token=token)}?limit={SR_PAGE_LIMIT}&offset={offset}"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, "smartrecruiters", transport, retry, limiter)
            self.last_board["pages"] += 1
            if status == 404 and offset == 0:
                # SmartRecruiters company tokens are CASE-SENSITIVE: a 404 on
                # the first page means the token (in this exact casing) is not
                # a canonical company id. The token is passed through verbatim
                # (never lower-cased); record the casing signal for review.
                self.last_board["errors"].append(
                    f"listing HTTP 404: company token {token!r} is not canonical "
                    f"(SR tokens are case-sensitive — verify the exact company id)")
                break
            if status != 200:
                self.last_board["errors"].append(f"listing HTTP {status} at offset {offset}")
                break
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                self.last_board["errors"].append("listing non-JSON")
                break
            content = data.get("content") if isinstance(data, dict) else None
            if not isinstance(content, list):
                break
            for item in content:
                if not isinstance(item, dict):
                    continue
                rec = mapper(item, json.dumps(item, ensure_ascii=False), employer, token)
                if rec is not None:
                    records.append(rec)
            if len(content) < SR_PAGE_LIMIT:
                break  # natural end
            offset += SR_PAGE_LIMIT
        else:
            self.last_board["list_truncated"] = True  # MAX_LIST_PAGES hit with full last page
        return records

    def _oracle_listing(self, token: str, mapper, employer: str, rl: MinGapRateLimiter,
                        transport, retry, limiter, limit: Optional[int]) -> List[JobRecord]:
        """Oracle HCM requisitions (offset pagination, limit=200)."""
        base, site = _oracle_base_site(token)
        records: List[JobRecord] = []
        offset = 0
        for _page in range(MAX_LIST_PAGES):
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            url = ORACLE_REQS.format(base=base, limit=ORACLE_PAGE_LIMIT, offset=offset, site=site)
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, "oracle_hcm", transport, retry, limiter)
            self.last_board["pages"] += 1
            if status != 200:
                self.last_board["errors"].append(f"listing HTTP {status} at offset {offset}")
                break
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                self.last_board["errors"].append("listing non-JSON")
                break
            items = _extract_items("oracle_hcm", data)
            if not items:
                break
            for item in items:
                if not isinstance(item, dict):
                    continue
                rec = mapper(item, json.dumps(item, ensure_ascii=False), employer, token)
                if rec is not None:
                    records.append(rec)
            if len(items) < ORACLE_PAGE_LIMIT:
                break
            offset += ORACLE_PAGE_LIMIT
        else:
            self.last_board["list_truncated"] = True
        return records

    # --- detail passes (best-effort) -------------------------------------------

    def _details(self, ats: str, token: str, records: List[JobRecord],
                 rl: MinGapRateLimiter, transport, retry, limiter) -> None:
        for rec in records:
            try:
                if ats == "smartrecruiters":
                    self._sr_detail(token, rec, rl, transport, retry, limiter)
                elif ats == "greenhouse" and not rec.description:
                    self._gh_detail(token, rec, rl, transport, retry, limiter)
                elif ats == "oracle_hcm":
                    # ALWAYS read the detail: the listing's ShortDescriptionStr
                    # is only a summary the detail's External sections REPLACE
                    # (and an empty detail items list marks the posting closed).
                    self._oracle_detail(token, rec, rl, transport, retry, limiter)
                # lever + greenhouse-with-content need no detail pass.
            except Exception as exc:  # non-fatal: the listing row stands
                self.last_board["errors"].append(f"detail {rec.ats_id}: {exc}")

    def _sr_detail(self, token: str, rec: JobRecord, rl: MinGapRateLimiter,
                   transport, retry, limiter) -> None:
        url = SR_DETAIL.format(token=token, posting_id=rec.ats_id)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(url, "smartrecruiters", transport, retry, limiter)
        self.last_board["pages"] += 1
        self.last_board["details_read"] += 1
        if status == 400:
            # ILLEGAL_ARGUMENT: a posting of ANOTHER company (wrong_company
            # lesson) — company verification signal; keep the listing row.
            self.last_board["errors"].append(f"detail 400 (wrong-company?) for {rec.ats_id}")
            return
        if status != 200:
            return  # best-effort
        try:
            detail = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return
        if not isinstance(detail, dict):
            return
        if detail.get("id") != rec.ats_id or not str(detail.get("name") or "").strip():
            return  # only an answer naming the posting says anything about it
        if detail.get("active") is False:
            rec.is_stale = True  # closed: 200 + active:false (never silently dropped)
            self.last_board["closed"] += 1
            return
        sections = (detail.get("jobAd") or {}).get("sections") if isinstance(detail.get("jobAd"), dict) else None
        if not rec.description and isinstance(sections, dict):
            parts = []
            for key in ("jobDescription", "qualifications", "additionalInformation", "companyDescription"):
                section = sections.get(key)
                if isinstance(section, dict):
                    text = section.get("text")
                    if isinstance(text, str) and text.strip():
                        parts.append(_strip_html(text))
            if parts:
                rec.description = "\n\n".join(parts)[:_DESCRIPTION_CAP]
        if not rec.apply_url and isinstance(detail.get("applyUrl"), str) and detail["applyUrl"].strip():
            rec.apply_url = detail["applyUrl"].strip()

    def _gh_detail(self, token: str, rec: JobRecord, rl: MinGapRateLimiter,
                   transport, retry, limiter) -> None:
        url = GH_DETAIL.format(token=token, job_id=rec.ats_id)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(url, "greenhouse", transport, retry, limiter)
        self.last_board["pages"] += 1
        self.last_board["details_read"] += 1
        if status == 404:
            rec.is_stale = True  # taken down: {"error": "Job not found"}, no closed marker
            self.last_board["closed"] += 1
            return
        if status != 200:
            return
        try:
            item = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return
        if isinstance(item, dict) and str(item.get("id")) == rec.ats_id:
            content = item.get("content")
            if isinstance(content, str) and content.strip():
                rec.description = html_mod.unescape(content).strip()[:_DESCRIPTION_CAP]

    def _oracle_detail(self, token: str, rec: JobRecord, rl: MinGapRateLimiter,
                       transport, retry, limiter) -> None:
        """Detail enrichment with the alpha's section fallback chain.

        ExternalDescription/Responsibilities/Qualifications REPLACE the
        listing's ShortDescriptionStr summary; a posting without its own text
        shows the employer's Corporate/Organization sections instead; an EMPTY
        items list means the posting is no longer posted (is_stale); a fully
        empty detail keeps the listing summary as the fallback.
        """
        base, _site = _oracle_base_site(token)
        url = ORACLE_DETAIL.format(base=base, posting_id=rec.ats_id)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(url, "oracle_hcm", transport, retry, limiter)
        self.last_board["pages"] += 1
        self.last_board["details_read"] += 1
        if status != 200:
            return  # EXPERIMENTAL upstream: best-effort
        try:
            data = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return
        if not isinstance(data, dict):
            return
        items = data.get("items")
        if isinstance(items, list):
            if not items:
                # The detail answer holds no requisition: no longer posted.
                rec.is_stale = True
                self.last_board["closed"] += 1
                return
            detail = items[0] if isinstance(items[0], dict) else None
        else:
            detail = data
        if detail is None:
            return
        contract = detail.get("ContractType")
        if isinstance(contract, str) and contract.strip() and not rec.engagement_type:
            rec.engagement_type = contract.strip()  # source label, kept verbatim
        parts = _oracle_sections(detail, (
            "ExternalDescriptionStr", "ExternalResponsibilitiesStr",
            "ExternalQualificationsStr"))
        if not parts and not rec.description:
            parts = _oracle_sections(detail, ("CorporateDescriptionStr",
                                              "OrganizationDescriptionStr"))
        if parts:
            # De-dup preserving order; `<p></p>` must not blank the summary.
            rec.description = "\n\n".join(dict.fromkeys(parts))[:_DESCRIPTION_CAP]

    def verify_company(self, probed_name: str, expected_name: str) -> bool:
        # Watchlist entries are curated, so company verification is a soft
        # check; keep the base substring match.
        return super().verify_company(probed_name, expected_name)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _oracle_sections(detail: Dict[str, Any], keys: Tuple[str, ...]) -> List[str]:
    """The text of each section in `keys` that has some once markup is gone."""
    texts = []
    for key in keys:
        value = detail.get(key)
        if isinstance(value, str):
            stripped = _strip_html(value)
            if stripped:
                texts.append(stripped)
    return texts


def _oracle_base_site(token: str) -> Tuple[str, str]:
    """(api base, siteNumber) from a full Oracle careers URL or a bare token."""
    t = (token or "").strip()
    if t.lower().startswith("http"):
        parsed = urlparse(t)
        base = f"{parsed.scheme}://{parsed.netloc}"
        site = (parse_qs(parsed.query).get("site_number") or ["CX_1"])[0]
        return base, site
    return ORACLE_FALLBACK_BASE, "CX_1"  # [VERIFY] bare-token fallback host


def _extract_items(ats: str, data: Any) -> List[Any]:
    """Per-ATS response envelope -> list of posting items."""
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        if ats == "greenhouse":
            return data.get("jobs") or []
        if ats == "lever":
            return data
        if ats == "smartrecruiters":
            return data.get("content") or []
        if ats == "oracle_hcm":
            items = data.get("items") or []
            return (items[0].get("items", []) if items and isinstance(items[0], dict) else items)
    return []


def _run_fetch(url: str, ats: str, transport: Optional[Transport],
               retry: Optional[RetryPolicy], limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider=ats, transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())

@register
class GreenhouseAdapter(CompanyPagesAdapter):
    provider_name = "greenhouse"
    default_ats = "greenhouse"
    # Mapped canonical fields (unmapped_keys_seen hygiene). Vendor metadata such as
    # data_compliance/metadata/education/offices/internal_job_id remains unmapped.
    CONSUMED_KEYS = {
        "id", "title", "content", "absolute_url", "hosted_url",
        "location", "departments", "company_name",
        "requisition_id", "first_published", "updated_at",
    }

    @staticmethod
    def detect(url: str) -> bool:
        return resolve_ats(url) == "greenhouse"


@register
class SmartRecruitersAdapter(CompanyPagesAdapter):
    provider_name = "smartrecruiters"
    default_ats = "smartrecruiters"
    # Mapped canonical fields. Genuine vendor metadata (customField, defaultJobAd,
    # experienceLevel, industry, jobAdId, ref, visibility, creator, compensation)
    # intentionally left unmapped.
    CONSUMED_KEYS = {
        "id", "name", "location", "typeOfEmployment",
        "department", "function", "refNumber", "releasedDate",
    }

    @staticmethod
    def detect(url: str) -> bool:
        return resolve_ats(url) == "smartrecruiters"
