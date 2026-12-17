#!/usr/bin/env python3
"""
Typed client stub pattern for custom / reverse-engineered ATS endpoints.

Use this when a board is NOT served by a known ATS vendor (personio, teamtailor,
...) but by a bespoke or reverse-engineered JSON/HTML endpoint. The pattern:

  1. Define a TypedDict (or dataclass) for the endpoint's response shape.
  2. Define a Client class with a typed `fetch()` method.
  3. Wire it into a BoardAdapter subclass (see e.g. a future custom provider).

This module provides the skeleton + one worked example (a generic paginated
JSON endpoint). It makes NO live network requests; the transport is injectable.

Why a typed client instead of a raw adapter: reverse-engineered endpoints often
have quirky pagination, auth, and field names. A typed client isolates that
complexity and gives the reviewer a clear schema to audit.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, AsyncIterator, Dict, Generic, List, Optional, TypeVar

from .base import BoardAdapter, JobRecord, make_global_id, make_uuid, now_iso
from .probe_verify import (
    HostConcurrencyLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

T = TypeVar("T")


# ---------------------------------------------------------------------------
# Generic typed client skeleton
# ---------------------------------------------------------------------------


@dataclass
class PaginatedResponse(Generic[T]):
    """A page of results from a paginated endpoint."""

    items: List[T]
    page: int
    total_pages: Optional[int] = None
    total_items: Optional[int] = None
    next_cursor: Optional[str] = None


class TypedClient(Generic[T]):
    """Base typed client for a reverse-engineered endpoint.

    Subclass and implement:
      * `parse_page(status, body, headers) -> PaginatedResponse[T]`
      * `request_url(page, cursor) -> str`  (or override `build_requests`)

    The client handles pagination, retry/backoff, and per-host concurrency via
    the shared probe_verify layer. It yields parsed items one page at a time.
    """

    def __init__(
        self,
        *,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        headers: Optional[Dict[str, str]] = None,
        max_pages: int = 100,
    ):
        self.transport = transport
        self.retry = retry or RetryPolicy()
        self.limiter = limiter or HostConcurrencyLimiter()
        self.headers = headers or {}
        self.max_pages = max_pages

    async def stream_pages(self, start_url: str) -> AsyncIterator[T]:
        """Yield parsed items across all pages (async generator)."""
        url: Optional[str] = start_url
        cursor: Optional[str] = None
        page = 0
        while url and page < self.max_pages:
            status, body, headers = await fetch_with_retry(
                url,
                transport=self.transport,
                retry=self.retry,
                limiter=self.limiter,
                headers=self.headers,
            )
            if status != 200:
                break
            parsed = self.parse_page(status, body, headers)
            page += 1
            for item in parsed.items:
                yield item
            # Advance to next page.
            url = self.next_url(parsed, page)
            cursor = parsed.next_cursor

    def parse_page(self, status: int, body: bytes, headers: Dict[str, str]) -> PaginatedResponse[T]:
        raise NotImplementedError

    def next_url(self, parsed: PaginatedResponse[T], page: int) -> Optional[str]:
        """Return the next page URL, or None to stop. Override for cursor pagination."""
        return None


# ---------------------------------------------------------------------------
# Worked example: generic paginated JSON endpoint
# ---------------------------------------------------------------------------


class GenericJsonClient(TypedClient[Dict[str, Any]]):
    """Typed client for a generic `{items: [...], next: <cursor|url>}` endpoint.

    This is the skeleton most reverse-engineered JSON boards fit. Adjust
    `items_key` / `next_key` to the endpoint's actual field names.
    """

    def __init__(self, items_key: str = "items", next_key: str = "next", **kwargs: Any):
        super().__init__(**kwargs)
        self.items_key = items_key
        self.next_key = next_key

    def parse_page(self, status: int, body: bytes, headers: Dict[str, str]) -> PaginatedResponse[Dict[str, Any]]:
        import json
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            return PaginatedResponse(items=[], page=0)
        items = data.get(self.items_key) or []
        nxt = data.get(self.next_key)
        return PaginatedResponse(
            items=items,
            page=0,
            total_items=data.get("total"),
            next_cursor=nxt if isinstance(nxt, str) else None,
        )

    def next_url(self, parsed: PaginatedResponse[Dict[str, Any]], page: int) -> Optional[str]:
        # For cursor-based, the caller supplies the base URL; here we just
        # signal "stop" — a real subclass would build the next URL.
        return None


# ---------------------------------------------------------------------------
# Adapter that wraps a TypedClient (custom provider pattern)
# ---------------------------------------------------------------------------


class CustomEndpointAdapter(BoardAdapter):
    """BoardAdapter that delegates to a TypedClient.

    Example for a reverse-engineered board:
        class AcmeCareersAdapter(CustomEndpointAdapter):
            provider_name = "acme_careers"
            client_cls = GenericJsonClient
            client_kwargs = {"items_key": "vacancies", "next_key": "nextCursor"}

            @staticmethod
            def detect(url): return "acme.careers" in url

            def map_item(self, item, slug, raw):
                return JobRecord(
                    global_id=make_global_id(self.provider_name, slug, item["id"]),
                    uuid=make_uuid(self.provider_name, item["id"], now_iso()),
                    ats_id=str(item["id"]),
                    url=item.get("url", ""),
                    title=item.get("title", ""),
                    company=item.get("company", ""),
                    ats_type=self.provider_name,
                    description=item.get("description", ""),
                    raw=raw,
                    # direct-extraction slots (explicit only):
                    is_remote=item.get("remote"),  # None if absent
                )
    """

    provider_name: str = ""
    client_cls: type = GenericJsonClient
    client_kwargs: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        raise NotImplementedError

    def map_item(self, item: Dict[str, Any], slug: str, raw: str) -> JobRecord:
        raise NotImplementedError

    def fetch_jobs(self, slug: str, **kwargs: Any) -> List[JobRecord]:
        """Fetch jobs via the typed client.

        NOTE: TypedClient.stream_pages is async; a synchronous fetch_jobs here
        would need asyncio.run() or an async caller. For the reference impl we
        document the shape; a real wiring would call this from an async context
        or wrap with asyncio.run(). See the adapter notes.
        """
        raise NotImplementedError(
            "CustomEndpointAdapter.fetch_jobs is a skeleton: wire the async "
            "TypedClient.stream_pages() from an async caller, or wrap with "
            "asyncio.run() for a sync entry point."
        )