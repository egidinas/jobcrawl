#!/usr/bin/env python3
"""
Provider registry, URL routing (detect), and board-entry resolution.

Mirrors the main-repo patterns (read-only reference):
  * jobcrawl/crawler/providers.mjs -> detect(url), resolve(entry), entryFor, metaOf()
  * jobcrawl/crawler/ats-resolve.mjs -> resolve(), entryFor, tiered slug logic

The registry is the single place that maps a URL or a (provider, slug) board
entry to the right BoardAdapter subclass. New providers are added by importing
their module and calling `register()`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

# Import adapters (each registers itself on import).
from . import base  # noqa: F401  (base is always imported first)


# ---------------------------------------------------------------------------
# Board entry
# ---------------------------------------------------------------------------


@dataclass
class BoardEntry:
    """One board to crawl: a provider + slug + optional probe metadata.

    `slug` defaults to "" so a URL-only entry (resolved via detect(url)) is
    valid. `provider` defaults to "" for the same reason.
    """

    provider: str = ""
    slug: str = ""
    name: str = ""
    url: str = ""
    # Optional probe result (from probe_verify.probe_and_verify) for resolve().
    probe: Optional[Dict[str, Any]] = None

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.slug}"


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------

# provider_name -> adapter class
_REGISTRY: Dict[str, type] = {}

# Ordered list of (detect_fn, provider_name) for URL routing. detect() is
# tried in registration order; first match wins.
_DETECTORS: List[Tuple[Callable[[str], bool], str]] = []


def register(adapter_cls: type) -> type:
    """Register a BoardAdapter subclass. Returns the class (usable as decorator)."""
    name = getattr(adapter_cls, "provider_name", "")
    if not name:
        raise ValueError(f"adapter {adapter_cls.__name__} has no provider_name")
    if name in _REGISTRY:
        raise ValueError(f"provider '{name}' already registered")
    _REGISTRY[name] = adapter_cls
    _DETECTORS.append((adapter_cls.detect, name))
    return adapter_cls


def registered_providers() -> List[str]:
    """Sorted list of registered provider names."""
    return sorted(_REGISTRY.keys())


def get_adapter(provider: str) -> Optional[type]:
    """Return the adapter class for a provider name, or None."""
    return _REGISTRY.get(provider)


# ---------------------------------------------------------------------------
# URL routing
# ---------------------------------------------------------------------------


def detect(url: str) -> Optional[str]:
    """Route a URL to a provider name, or None if no adapter matches.

    Tries each registered adapter's detect() in registration order; first True
    wins. This is the URL-first entry point (a careers URL -> provider).
    """
    if not url:
        return None
    for detect_fn, name in _DETECTORS:
        try:
            if detect_fn(url):
                return name
        except Exception:
            # A broken detector must not break routing; skip it.
            continue
    return None


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------


def resolve(entry: BoardEntry) -> Optional[type]:
    """Resolve a BoardEntry to its adapter class.

    Resolution order:
      1. Explicit entry.provider (if it names a registered provider).
      2. URL-based detect(entry.url) when provider is empty/unknown.
      3. None if nothing matches.
    """
    if entry.provider and entry.provider in _REGISTRY:
        return _REGISTRY[entry.provider]
    if entry.url:
        prov = detect(entry.url)
        if prov:
            return _REGISTRY[prov]
    return None


def entry_for(
    provider: str,
    slug: str,
    name: str = "",
    probe: Optional[Dict[str, Any]] = None,
) -> BoardEntry:
    """Build a BoardEntry. Convenience alias matching ats-resolve.mjs entryFor().

    `probe` is an optional pre-computed probe result (see probe_verify.py).
    """
    return BoardEntry(provider=provider, slug=slug, name=name, probe=probe)


# ---------------------------------------------------------------------------
# Slug normalization (shared with scope_filter.normalize_slug semantics)
# ---------------------------------------------------------------------------

# Bare-slug ATS hosts (subdomain providers). Used to extract the subdomain when
# a full URL was pasted into the slug field.
_BARE_SLUG_HOSTS = (
    "teamtailor", "recruitee", "softgarden", "personio", "join", "workable",
    "bamboohr", "breezy", "pinpoint", "smartrecruiters", "ashby", "lever",
)

# Carrier providers whose slug is a full tenant URL.
_CARRIER_PROVIDERS = {
    "successfactors", "workday", "oracle", "jibe", "phenom", "career_site",
    "csod", "radancy",
}


def normalize_slug(provider: str, slug: str) -> Tuple[str, str, bool]:
    """Return (normalized_slug, domain, is_carrier_url).

    Mirrors scope_filter.normalize_slug so board keys are consistent between
    the scope filter and the adapters.
    """
    s = (slug or "").strip()
    is_bare = provider not in _CARRIER_PROVIDERS
    if is_bare and s.startswith("http"):
        m = re.match(
            rf"^https?://([\w.-]+)\.({'|'.join(_BARE_SLUG_HOSTS)})\.(com|io|de|co)\b",
            s,
        )
        if m:
            return m.group(1).lower(), f"{m.group(1)}.{m.group(2)}.{m.group(3)}", False
    is_carrier = provider in _CARRIER_PROVIDERS or s.startswith("http")
    if is_carrier:
        host = _host_of(s)
        return (host[4:] if host.startswith("www.") else host), host, True
    return s.lower(), "", False


def _host_of(url: str) -> str:
    u = re.sub(r"^https?://", "", url, flags=re.I)
    u = u.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    return u.lower().strip(".")


# ---------------------------------------------------------------------------
# Auto-register the built-in providers
# ---------------------------------------------------------------------------

def _load_builtin_providers() -> None:
    """Import and register the built-in provider modules."""
    from . import (  # noqa: F401
        personio,
        softgarden,
        teamtailor,
        join_com,
        eures,
        bundesagentur,
        company_pages,
        sap_hr_cloud,
        bamboohr,
        adp,
        icims,
        workday,
        jsonld_fallback,
        eightfold,
        phenom,
        talentbrew,
        career_site,
        ashby,
        lever,
        recruitee,
        workable,
        bite,
        breezy,
        onlyfy,
        paylocity,
        rippling,
        varbi,
        reachmee,
        pinpoint,
        jazzhr,
        zoho_recruit,
        dvinci,
        homerun,
        jobvite,
        manatal,
        dayforce,
        taleo,
        paycom,
        talentsoft,
        comeet,
        gem,
        jibe,
    )


# Register on first import of this module.
try:
    _load_builtin_providers()
except ImportError:
    # Provider modules may not all exist yet during incremental development;
    # register() is idempotent per provider and the registry degrades gracefully.
    pass