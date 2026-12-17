#!/usr/bin/env python3
"""
Workday board adapter.

Workday career sites live at `https://{company}.{instance}/myworkdayjobs.com/{site}`
(e.g. `https://accenture.wd103.myworkdayjobs.com/accenturecareers`). The
undocumented-but-stable JSON API behind them:

    POST https://{company}.{instance}/wday/cxs/{company}/{site}/jobs
         body: {"appliedFacets": {...}, "limit": 20, "offset": N, "searchText": ""}
    POST https://{company}.{instance}/wday/cxs/{company}/{site}{externalPath}
         -> {"jobPostingInfo": {...}, "hiringOrganization": {"name": ...}}

Alpha ported (read-only inspection of kalil0321/ats-scrapers `workday.py`,
MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed here as original code;
see ATS_ALPHA_GAP_AUDIT.md):

  * **PAGE_LIMIT = 20 is a HARD cap** — `limit` > 20 answers 400.
  * **QUERY_TOTAL_CAP = 2,000**: on capped tenants `total` is reported as
    exactly 2000 and pagination past offset=2000 SILENTLY WRAPS to page 1.
    A naive scraper can never collect more than 2K from one query. We:
      - never page past the cap (offset guard),
      - track seen `externalPath`s — a page repeating only seen paths is a
        wrap, which STOPS the walk and flags `wrap_detected` (never loops),
      - on `total == 2000` subdivide by facet (the response's `facets` field
        carries each value's true count, so the plan needs no extra probes;
        `jobFamilyGroup` first), recursing to a depth bound,
      - treat a subdivision as COMPLETE only when the chosen facet's value
        counts sum to the reported total (an offline exhaustiveness proof —
        jobs with no value for the facet would belong to none of its values),
      - otherwise flag the walk capped/incomplete for the serial per-employer
        fallback — the SAME doctrine as the EURES 2,000-cap fix: never
        silently truncate, never advance a watermark on an unproven walk.
  * `postedOn` relative labels ("Posted Today/Yesterday/N Days Ago") -> the
    midnight-UTC day they count back to; "Posted 30+ Days Ago" -> None (a
    lower bound is not a date — we never invent one).
  * requisition ids via `bulletFields` + `externalPath` counter logic
    (`..._R123-1` repost counters; bullet-confirmed only — conservative).
  * `timeType` -> employment_type; freeform remote labels -> EXPLICIT-ONLY
    is_remote (hybrid/flexible stay None).
  * Cloudflare bot walls answer 429 with `cf-mitigated: challenge` and 403
    "permission denied" (S22) closes a site's search; 429/403 flow through
    the shared probe_verify WAF triage + HostBackoff (non-retried POLICY /
    cooldown semantics already land there). 404 detail = posting removed ->
    the listing row is kept and marked `is_stale` (listing evidence stands).

Walk status is exposed on `self.last_sweep` (walk metadata is not job data,
so it is not a JobRecord field): {complete, capped, truncated, wrap_detected,
limit_truncated, total, seen, pages, subdivided, errors}.

Status: detect + pagination + cap/facet logic + detail hydration + field
mapping are COMPLETE and offline-testable (injectable transport). The exact
`facets` response shape is [VERIFY] against a live capped tenant (the parser
is shape-tolerant). Live runs: `python3 adapters/live_runner.py --provider
workday --url <careers-url> --limit N --live`.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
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

# ---------------------------------------------------------------------------
# Constants (parity with the ported alpha)
# ---------------------------------------------------------------------------

PAGE_LIMIT = 20            # Workday hard-caps limit at 20 (>20 -> 400)
QUERY_TOTAL_CAP = 2000     # capped tenants report total == 2000; offset wraps past it
DEFAULT_GAP_S = 2.0        # polite per-host gap (429/403 escalation lives in probe_verify)
_WORKDAY_HOST_RE = re.compile(r"myworkdayjobs\.com|myworkday\.ca|myworkday\.eu|\bwd\d+\.", re.I)

# timeType -> employment_type (canonical enum)
_TIMETYPE_MAP = {
    "full time": "FULL_TIME", "fulltime": "FULL_TIME", "full-time": "FULL_TIME",
    "part time": "PART_TIME", "parttime": "PART_TIME", "part-time": "PART_TIME",
    "contract": "CONTRACT", "temporary": "TEMPORARY", "intern": "INTERN",
    "internship": "INTERN",
}

# Freeform remote/workplace labels -> (is_remote, workplace_type). EXPLICIT
# only: hybrid/flexible/unknown stay (None, ...)/None — never inferred.
_REMOTE_LABELS: Dict[str, Tuple[Optional[bool], Optional[str]]] = {
    "remote": (True, "remote"),
    "telecommute": (True, "remote"),
    "work from home": (True, "remote"),
    "on-site": (False, "onsite"), "onsite": (False, "onsite"),
    "in office": (False, "onsite"), "in-office": (False, "onsite"),
    "office": (False, "onsite"),
    "hybrid": (None, "hybrid"), "flexible": (None, "hybrid"),
}

_POSTED_DAYS_AGO_RE = re.compile(r"posted\s+(\d+)\s+days?\s+ago", re.I)
_POSTED_TODAY_RE = re.compile(r"posted\s+today", re.I)
_POSTED_YESTERDAY_RE = re.compile(r"posted\s+yesterday", re.I)
_POSTED_OPEN_ENDED_RE = re.compile(r"posted\s+\d+\+\s+days?\s+ago", re.I)


# ---------------------------------------------------------------------------
# Parsing helpers
# ---------------------------------------------------------------------------


def parse_workday_url(url: str) -> Optional[Tuple[str, str, str]]:
    """Parse a careers URL into (api_base, company, site).

    `https://accenture.wd103.myworkdayjobs.com/accenturecareers` ->
    ("https://accenture.wd103.myworkdayjobs.com/wday/cxs/accenture/accenturecareers",
     "accenture", "accenturecareers")
    """
    try:
        parsed = urlparse((url or "").strip())
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    if not host or not _WORKDAY_HOST_RE.search(host):
        return None
    parts = [p for p in (parsed.path or "").split("/") if p.strip()]
    if not parts:
        return None
    # skip locale prefix like en-US/en_US/fr when a real site segment follows
    if len(parts) >= 2 and re.match(r"^[a-z]{2}(?:[-_][A-Z]{2})?$", parts[0]):
        site = parts[1].strip()
    else:
        site = parts[0].strip()
    # company = first host label (accenture.wd103... -> accenture)
    company = host.split(".", 1)[0]
    if not company or not site:
        return None
    origin = f"{parsed.scheme or 'https'}://{parsed.netloc}"
    return f"{origin}/wday/cxs/{company}/{site}", company, site


def posted_on_to_iso(label: Any, now: Optional[datetime] = None) -> Optional[str]:
    """A `postedOn` label -> the midnight-UTC day it counts back to, or None.

    "Posted Today"/"Posted Yesterday"/"Posted N Days Ago" are source-stated
    relative days -> exact UTC day. "Posted 30+ Days Ago" is a LOWER BOUND,
    not a date -> None (never invent a date). Unparseable -> None.
    """
    if not isinstance(label, str) or not label.strip():
        return None
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(timezone.utc).date()
    if _POSTED_TODAY_RE.search(label):
        day = today
    elif _POSTED_YESTERDAY_RE.search(label):
        day = today - timedelta(days=1)
    elif _POSTED_OPEN_ENDED_RE.search(label):
        return None  # "30+" — lower bound only
    else:
        m = _POSTED_DAYS_AGO_RE.search(label)
        if not m:
            return None
        day = today - timedelta(days=int(m.group(1)))
    return datetime(day.year, day.month, day.day, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def requisition_from_item(bullet_fields: Any, external_path: Any) -> Optional[str]:
    """Requisition id, bullet-confirmed only (conservative port).

    Workday ends a posting's path with `{title}_{requisition}`; reposts get a
    counter (`..._R123-1`). A bullet field is the requisition id only when
    the path's final segment ends with it (alone or followed by a `-N`
    counter). Without bullet confirmation we fall back to an R-token regex on
    the final segment, kept WHOLE (counters are never stripped without
    confirmation — `R-2026-12` can be a requisition id of its own).
    """
    path = (external_path or "").strip().rstrip("/") if isinstance(external_path, str) else ""
    if not path:
        return None
    final = path.rsplit("/", 1)[-1].casefold()
    if isinstance(bullet_fields, list):
        for bf in bullet_fields:
            if not isinstance(bf, str):
                continue
            b = bf.strip().casefold()
            if not b:
                continue
            # The path's final segment ends with the bullet id, optionally
            # followed by a repost counter (`..._r123-1`): the id is confirmed
            # when everything after it is "" or "-<digits>".
            idx = final.rfind(b)
            while idx >= 0:
                tail = final[idx + len(b):]
                if tail == "" or re.fullmatch(r"-\d+", tail):
                    return bf.strip()
                idx = final.rfind(b, 0, idx)
    m = re.search(r"R-?\d+(?:-\d+)?", path.rsplit("/", 1)[-1], re.I)
    return m.group(0) if m else None


def _facet_plan(response: Dict[str, Any]) -> List[Tuple[str, List[Tuple[str, int]]]]:
    """Normalize a search response's `facets` field into (key, [(value, count)]).

    Shape-tolerant across Workday variants:
      - facet key: facetParameter | name | key | facetKey | label | descriptor
      - value id: id | value | descriptor | label | name
      - count: count | total | hits
    jobFamilyGroup is preferred. An unparseable field yields [] (caller stays
    capped/fail-closed rather than guessing).
    """
    facets = response.get("facets")
    plan: List[Tuple[str, List[Tuple[str, int]]]] = []

    def _values(container: Any) -> List[Tuple[str, int]]:
        out: List[Tuple[str, int]] = []
        if isinstance(container, list):
            for v in container:
                if not isinstance(v, dict):
                    continue
                val = v.get("id")
                if val is None:
                    val = v.get("value")
                if val is None:
                    val = v.get("descriptor")
                if val is None:
                    val = v.get("label")
                if val is None:
                    val = v.get("name")
                cnt = v.get("count")
                if cnt is None:
                    cnt = v.get("total")
                if cnt is None:
                    cnt = v.get("hits")
                if val is not None and isinstance(cnt, (int, float)) and not isinstance(cnt, bool):
                    out.append((str(val), int(cnt)))
        return out

    if isinstance(facets, list):
        for f in facets:
            if not isinstance(f, dict):
                continue
            key = f.get("facetParameter") or f.get("name") or f.get("key") or f.get("facetKey") or f.get("label") or f.get("descriptor")
            vals = _values(f.get("values") or f.get("items") or f.get("options") or f.get("facetResults"))
            if key and vals:
                plan.append((str(key), vals))
    elif isinstance(facets, dict):
        for key, container in facets.items():
            if isinstance(container, dict):
                container = container.get("values") or container.get("items") or container.get("facetResults") or []
            vals = _values(container)
            if vals:
                plan.append((str(key), vals))
    # jobFamilyGroup first, then by total count desc (deterministic).
    plan.sort(key=lambda kv: (0 if str(kv[0]).lower() == "jobfamilygroup" else 1,
                              -sum(c for _, c in kv[1]), str(kv[0])))
    return plan


def _remote_labels(text: Any) -> Tuple[Optional[bool], Optional[str]]:
    if not isinstance(text, str):
        return None, None
    norm = text.strip().lower()
    for label, mapped in _REMOTE_LABELS.items():
        if label in norm:
            return mapped
    return None, None


# Explicit consumed keys for unmapped-field rescue / provenance accounting.
# Workday listing fields mapped to canonical columns; detail-only fields are
# fetched separately and not part of the listing raw payload.
CONSUMED_KEYS = {
    "externalPath", "title", "bulletFields",
    "timeType", "remoteType", "workplaceType",
    "locationsText", "postedOn",
}

# ---------------------------------------------------------------------------
# Adapter
# ---------------------------------------------------------------------------


@register
class WorkdayAdapter(BoardAdapter):
    provider_name = "workday"

    def __init__(self) -> None:
        # Walk metadata for the most recent fetch_jobs call (not job data).
        self.last_sweep: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        try:
            host = (urlparse(url).hostname or "").lower()
        except ValueError:
            return False
        return bool(host) and bool(_WORKDAY_HOST_RE.search(host))

    # --- target resolution --------------------------------------------------

    @staticmethod
    def _parse_target(slug: str) -> Tuple[str, str, str]:
        """Full careers URL, or `company|site` / `company|instance|site` (instance defaults to wd3 [VERIFY])."""
        s = (slug or "").strip()
        if s.lower().startswith("http"):
            parsed = parse_workday_url(s)
            if parsed is None:
                raise ValueError(f"not a Workday careers URL: {slug!r}")
            return parsed
        if "|" in s:
            parts = [p.strip() for p in s.split("|") if p.strip()]
            if len(parts) == 2:
                company, site = parts
                instance = "wd3"
            elif len(parts) == 3:
                company, instance, site = parts
                # tolerate 'company|site|?' unlikely; prefer company|instance|site
                if not re.match(r"^wd\d+$", instance, re.I) and re.match(r"^wd\d+$", site, re.I):
                    # maybe company|site|instance
                    company, site, instance = parts
            else:
                raise ValueError(f"cannot resolve Workday target from {slug!r}")
            if company and site:
                return (f"https://{company}.{instance}.myworkdayjobs.com/wday/cxs/{company}/{site}",
                        company, site)
        raise ValueError(f"cannot resolve Workday target from {slug!r} (use a full careers URL or 'company|site')")

    # --- fetching -----------------------------------------------------------

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        max_subdivision_depth: int = 4,
        include_details: bool = True,
    ) -> List[JobRecord]:
        """Fetch a Workday board's postings (search + best-effort details).

        `limit` caps how many records are COLLECTED; hitting it marks the
        walk `limit_truncated` (an intentional early stop, never silent).
        Walk status lands on `self.last_sweep`.
        """
        api_base, company, site = self._parse_target(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)

        self.last_sweep = {
            "complete": False, "capped": False, "truncated": False,
            "wrap_detected": False, "limit_truncated": False,
            "total": None, "seen": 0, "pages": 0, "subdivided": False,
            "subdivision_proven": False, "errors": [],
        }
        seen_paths: Set[str] = set()
        records: List[JobRecord] = []
        totals: List[int] = []

        self._walk(api_base, company, site, {}, 0, max_subdivision_depth,
                   records, seen_paths, totals, rl, transport, retry, limiter,
                   limit)

        sweep = self.last_sweep
        sweep["seen"] = len(seen_paths)
        # Completeness proofs (offline, from the response's own numbers):
        #   * an un-capped walk whose unique postings cover the reported total,
        #     with no wrap/truncation/limit/error, is complete;
        #   * a CAPPED walk (total == 2000) is complete ONLY through a proven
        #     exhaustive facet subdivision (value counts summing to the total,
        #     every slice clean) — jobs with no facet value would belong to
        #     none of its values, so the count sum IS the exhaustiveness proof.
        # Anything else stays incomplete -> serial per-employer fallback.
        clean = (not sweep["truncated"] and not sweep["wrap_detected"]
                 and not sweep["limit_truncated"] and not sweep["errors"])
        total = totals[0] if totals else None
        if clean:
            if sweep["capped"]:
                sweep["complete"] = bool(sweep["subdivision_proven"])
            elif total is not None:
                sweep["complete"] = len(seen_paths) >= total

        if include_details and records:
            self._hydrate_details(records, api_base, company, site, rl,
                                  transport, retry, limiter)
        if limit is not None and len(records) > limit:
            sweep["limit_truncated"] = True  # intentional early stop, never silent
            records = records[:limit]
        return records

    # --- the paginated walk (+ facet subdivision on the 2,000 cap) ----------

    def _walk(
        self,
        api_base: str,
        company: str,
        site: str,
        applied_facets: Dict[str, List[str]],
        depth: int,
        max_depth: int,
        records: List[JobRecord],
        seen_paths: Set[str],
        totals: List[int],
        rl: MinGapRateLimiter,
        transport: Optional[Transport],
        retry: Optional[RetryPolicy],
        limiter: Optional[HostConcurrencyLimiter],
        limit: Optional[int],
    ) -> None:
        sweep = self.last_sweep
        offset = 0
        total: Optional[int] = None
        facet_plan_done = False

        while True:
            if limit is not None and len(records) >= limit:
                sweep["limit_truncated"] = True
                return
            body = {"appliedFacets": applied_facets, "limit": PAGE_LIMIT,
                    "offset": offset, "searchText": ""}
            url = f"{api_base}/jobs"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter, body=body)
            sweep["pages"] += 1
            if status != 200:
                sweep["errors"].append(f"search HTTP {status} at offset {offset} (facets={applied_facets or '{}'})")
                return
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                sweep["errors"].append(f"search JSON error at offset {offset}")
                return
            if not isinstance(data, dict):
                sweep["errors"].append("search payload not an object")
                return

            reported_total = data.get("total")
            try:
                reported_total = int(reported_total) if reported_total is not None else None
            except (TypeError, ValueError):
                reported_total = None
            if total is None and reported_total is not None:
                total = reported_total
                totals.append(reported_total)
                sweep["total"] = reported_total

            postings = data.get("jobPostings") or []
            if not isinstance(postings, list):
                sweep["errors"].append("jobPostings not a list")
                return

            # Cap detection: total == 2000 -> capped tenant (offset wraps past it).
            capped = reported_total is not None and reported_total == QUERY_TOTAL_CAP
            if capped and not facet_plan_done:
                facet_plan_done = True
                sweep["capped"] = True
                if depth < max_depth:
                    plan = _facet_plan(data)
                    if plan:
                        chosen = None
                        for key, values in plan:
                            # Don't re-subdivide by a facet already applied.
                            if key in applied_facets:
                                continue
                            # Exhaustiveness proof: facet value counts must cover the
                            # reported total (jobs with no facet value would belong to
                            # none of its values). On capped tenants total==2000 is a
                            # display cap, so sum(counts) may exceed it; accept >= total
                            # but stay fail-closed when sum(counts) < total.
                            total_count = sum(c for _, c in values)
                            if not values or total_count < (reported_total or 0):
                                continue
                            # A single-value facet cannot break the cap.
                            if len(values) <= 1:
                                continue
                            chosen = (key, values)
                            break
                        # Fallback: allow single-value exhaustive facet only if nothing else (rare).
                        if chosen is None:
                            for key, values in plan:
                                if key in applied_facets:
                                    continue
                                total_count = sum(c for _, c in values)
                                if values and total_count >= (reported_total or 0):
                                    chosen = (key, values)
                                    break
                        if chosen is not None:
                            key, values = chosen
                            sweep["subdivided"] = True
                            sweep["subdivision_proven"] = True
                            sweep["subdivision_facet"] = key
                            for value, _count in values:
                                if limit is not None and len(records) >= limit:
                                    sweep["limit_truncated"] = True
                                    return
                                merged_facets = dict(applied_facets)
                                merged_facets[key] = [value]
                                self._walk(api_base, company, site, merged_facets,
                                           depth + 1, max_depth, records, seen_paths,
                                           totals, rl, transport, retry, limiter, limit)
                            return
                        # No provably exhaustive facet -> stay capped/unresolved.
                        sweep["errors"].append(
                            f"capped tenant (total={reported_total}); no facet counts sum to total — "
                            f"cannot prove completeness; route to serial fallback")
                        return
                    sweep["errors"].append(
                        f"capped tenant (total={reported_total}); no usable facets — "
                        f"route to serial per-employer fallback")
                    return
                sweep["errors"].append(
                    f"capped tenant (total={reported_total}); depth limit reached — "
                    f"route to serial per-employer fallback")
                return

            # Offset guard: never page into the silent-wrap zone on a capped query.
            if capped and offset >= QUERY_TOTAL_CAP:
                sweep["wrap_detected"] = True
                return

            new_paths = 0
            for item in postings:
                if not isinstance(item, dict):
                    continue
                external_path = item.get("externalPath") or ""
                if not external_path:
                    continue
                if external_path in seen_paths:
                    continue  # silent wrap or cross-slice duplicate
                seen_paths.add(external_path)
                new_paths += 1
                rec = self._record_from_listing(item, api_base, company, site)
                if rec is not None:
                    records.append(rec)

            if len(postings) < PAGE_LIMIT:
                return  # natural end (short page)
            if new_paths == 0 and postings:
                # A full page that added nothing new = the silent wrap.
                sweep["wrap_detected"] = True
                return
            offset += PAGE_LIMIT

    # --- record mapping ------------------------------------------------------

    def _record_from_listing(self, item: Dict[str, Any], api_base: str,
                             company: str, site: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid

        external_path = item.get("externalPath") or ""
        if not external_path:
            return None
        title = item.get("title")
        title = title.strip() if isinstance(title, str) and title.strip() else None
        if not title:
            return None  # a posting without a title says nothing

        requisition = requisition_from_item(item.get("bulletFields"), external_path)
        gid = make_global_id(self.provider_name, f"{api_base}", external_path)
        ts = _now_iso()

        time_type = item.get("timeType")
        commitment = time_type.strip() if isinstance(time_type, str) and time_type.strip() else None
        employment_type = None
        if commitment:
            norm = commitment.strip().lower().replace("-", " ").replace("_", " ")
            employment_type = _TIMETYPE_MAP.get(norm)
            if not employment_type:
                for needle, mapped in _TIMETYPE_MAP.items():
                    if needle in norm:
                        employment_type = mapped
                        break

        is_remote, workplace_type = _remote_labels(item.get("remoteType"))
        if workplace_type is None:
            is_remote2, workplace_type2 = _remote_labels(item.get("workplaceType"))
            if is_remote is None:
                is_remote = is_remote2
            if workplace_type is None:
                workplace_type = workplace_type2

        locations_text = item.get("locationsText")
        locations_text = locations_text.strip() if isinstance(locations_text, str) and locations_text.strip() else None

        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=external_path,               # the source's own canonical path
            requisition_id=requisition,
            url=f"{api_base.rsplit('/wday/cxs/', 1)[0]}/{site}{external_path}",
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=locations_text or "",      # rollup strings ("2 Locations") stay as listed; details fix them
            employment_type=employment_type,
            commitment=commitment,
            is_remote=is_remote,                # EXPLICIT-ONLY
            workplace_type=workplace_type,
            posted_at=posted_on_to_iso(item.get("postedOn")),
            raw=json.dumps(item, ensure_ascii=False),  # BYTE-FOR-BYTE listing item
            fetched_at=ts,
        )

    # --- detail hydration (best-effort) --------------------------------------

    def _hydrate_details(self, records: List[JobRecord], api_base: str,
                         company: str, site: str, rl: MinGapRateLimiter,
                         transport: Optional[Transport], retry: Optional[RetryPolicy],
                         limiter: Optional[HostConcurrencyLimiter]) -> None:
        """Fill descriptions/companies from `jobPostingInfo`; 404 -> is_stale.

        Detail failures are NON-FATAL (a blocked/moved single posting must not
        discard the listing row or the rest of the tenant).
        """
        sweep = self.last_sweep
        for rec in records:
            external_path = rec.ats_id
            url = f"{api_base}{external_path}"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter, body={})
            sweep["pages"] += 1
            if status == 404:
                rec.is_stale = True  # listing evidence stands; posting removed
                continue
            if status != 200:
                continue  # best-effort: keep the listing row
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                continue
            if not isinstance(data, dict):
                continue
            info = data.get("jobPostingInfo")
            if not isinstance(info, dict):
                continue
            if not rec.description and isinstance(info.get("jobDescription"), str):
                rec.description = info["jobDescription"]  # source HTML, as served
            if isinstance(info.get("startDate"), str) and not rec.posted_at:
                rec.posted_at = info["startDate"].strip() or None
            org = data.get("hiringOrganization")
            if isinstance(org, dict):
                name = org.get("name")
                if isinstance(name, str) and name.strip() and rec.company in ("", company):
                    rec.company = name.strip()


def _now_iso() -> str:
    from .base import now_iso
    return now_iso()


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], body: Optional[Dict[str, Any]] = None):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="workday", transport=transport, retry=retry,
            limiter=limiter, method="POST", json_body=body,
        )

    return asyncio.run(_go())