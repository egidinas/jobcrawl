#!/usr/bin/env python3
"""
Homerun (homerun.co) board adapter.

Public Atom feed per tenant:
    GET https://{slug}.homerun.co/feed  (and fallback https://feed.homerun.co/{slug})

Feed contains active jobs with title, link, id, updated/published, content.
No pagination.

Reference contract: kalil0321/ats-scrapers `homerun.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: some tenants use custom domain or feed URL variant; detail-page
JSON-LD enrichment is optional and not required for base extraction.
"""

from __future__ import annotations
from .base import USER_AGENT

import json
import re
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional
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
    "id", "title", "link", "url", "content", "summary", "updated", "published",
    "author", "location", "department", "employmentType", "remote",
}


class HomerunError(RuntimeError):
    """A Homerun board could not be read."""


def _local(tag: str) -> str:
    return tag.split("}", 1)[-1].lower() if isinstance(tag, str) else ""


def _text(el: Optional[ET.Element]) -> Optional[str]:
    if el is None or el.text is None:
        return None
    t = re.sub(r"\s+", " ", el.text).strip()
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


def _html_to_text(v: Any) -> str:
    if not isinstance(v, str) or not v.strip():
        return ""
    t = re.sub(r"<[^>]+>", " ", v)
    t = t.replace("&nbsp;", " ").replace("&amp;", "&")
    return re.sub(r"\s+", " ", t).strip()


def parse_atom(feed_xml: str) -> List[Dict[str, Any]]:
    try:
        root = ET.fromstring(feed_xml)
    except ET.ParseError as e:
        raise HomerunError(f"invalid homerun atom feed: {e}")
    entries: List[Dict[str, Any]] = []
    # Atom entries
    for entry in root.iter():
        if _local(entry.tag) != "entry":
            continue
        row: Dict[str, Any] = {}
        for child in list(entry):
            name = _local(child.tag)
            if name in ("title", "id", "updated", "published", "summary", "content"):
                # content may be HTML
                if name in ("content", "summary"):
                    row[name] = "".join(child.itertext()).strip() or (child.text or "")
                else:
                    row[name] = _text(child)
            elif name == "link":
                href = child.attrib.get("href")
                rel = child.attrib.get("rel", "alternate")
                if href and (rel == "alternate" or "url" not in row):
                    row["url"] = href
            elif name == "author":
                nm = None
                for sub in list(child):
                    if _local(sub.tag) == "name":
                        nm = _text(sub)
                if nm:
                    row["author"] = nm
        entries.append(row)
    return entries


@register
class HomerunAdapter(BoardAdapter):
    provider_name = "homerun"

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
        return host == "homerun.co" or host.endswith(".homerun.co") or host == "app.homerun.co"

    @staticmethod
    def _resolve_bases(slug: str) -> List[str]:
        s = (slug or "").strip()
        if not s:
            raise HomerunError("empty homerun slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise HomerunError(f"not a usable homerun URL: {slug!r}")
            base = f"{p.scheme}://{p.netloc}"
            # if already a feed URL, use it
            if "feed" in (p.path or ""):
                return [f"{base}{p.path}"]
            tenant = p.netloc.split(".")[0]
            return [f"{base}/feed", f"https://feed.homerun.co/{tenant}"]
        if "/" in s or " " in s:
            raise HomerunError(f"homerun slug must be a bare tenant name or full URL: {slug!r}")
        return [f"https://{s}.homerun.co/feed", f"https://feed.homerun.co/{s}"]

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
        include_details: bool = True,  # no-op
    ) -> List[JobRecord]:
        bases = self._resolve_bases(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"bases": bases, "items": 0, "errors": []}

        last_err = None
        entries: List[Dict[str, Any]] = []
        used_base = bases[0]
        for feed_url in bases:
            rl.wait()
            status, raw, _headers = _run_fetch(
                feed_url, transport, retry, limiter,
                headers={"Accept": "application/atom+xml,application/xml,text/xml,*/*", "User-Agent": USER_AGENT},
            )
            if status == 200:
                try:
                    entries = parse_atom(raw.decode("utf-8", errors="replace"))
                    used_base = feed_url
                    break
                except HomerunError as e:
                    last_err = e
                    continue
            elif status in (404, 410):
                last_err = HomerunError(f"homerun feed not found: {feed_url} (HTTP {status})")
                continue
            else:
                last_err = HomerunError(f"homerun feed HTTP {status} for {feed_url}")
                continue
        else:
            if last_err:
                raise last_err
            raise HomerunError(f"homerun could not read feed for {slug!r}")

        records: List[JobRecord] = []
        seen: set = set()
        for entry in entries:
            rec = self._record(entry, used_base, board_config=board_config, slug=slug)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["feed_url"] = used_base
        return records

    def _record(self, entry: Dict[str, Any], feed_url: str, *, board_config: Optional[BoardConfig] = None, slug: str = "") -> Optional[JobRecord]:
        title = _norm_space(entry.get("title"))
        if not title:
            return None
        url = entry.get("url") or entry.get("id")
        if not isinstance(url, str) or not url.strip():
            return None
        url = url.strip()
        ats_id = str(entry.get("id") or url.rsplit("/", 1)[-1]).strip()
        if not ats_id:
            return None

        description = _html_to_text(entry.get("content") or entry.get("summary"))
        posted = _normalize_posted_at(entry.get("published"))
        updated = _normalize_posted_at(entry.get("updated"))

        # try to extract location/department from content labels (best-effort)
        location = ""
        department = None
        content_text = _html_to_text(entry.get("content") or "")
        m = re.search(r"Location[:\s]+([^|\n]{2,80})", content_text, re.I)
        if m:
            location = m.group(1).strip()
        m = re.search(r"Department[:\s]+([^|\n]{2,80})", content_text, re.I)
        if m:
            department = m.group(1).strip()

        company = (board_config.name if board_config and board_config.name else None) or _norm_space(entry.get("author")) or slug or urlparse(feed_url).hostname or ""
        gid = make_global_id(self.provider_name, urlparse(feed_url).hostname or slug, ats_id)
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
            description=description[:25000],
            is_remote=None,  # explicit-only; feed rarely states
            department=department,
            posted_at=posted,
            source_updated_at=updated,
            raw=json.dumps(entry, ensure_ascii=False),
            fetched_at=ts,
        )


def _norm_space(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="homerun", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "application/atom+xml"},
        )

    return asyncio.run(_go())
