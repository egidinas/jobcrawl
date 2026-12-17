#!/usr/bin/env python3
"""Per-employer boilerplate stripping and content_hash.

Additive module for scale_dedup_v2. Stdlib only.
"""
from __future__ import annotations

import hashlib
import html as html_lib
import json
import re
import unicodedata
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: List[str] = []

    def handle_data(self, data: str) -> None:
        if data:
            self.parts.append(data)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() in {"br", "p", "div", "li", "tr", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6"}:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in {"p", "div", "li", "tr", "section", "article"}:
            self.parts.append("\n")


def _strip_html(text: str) -> str:
    if not text:
        return ""
    try:
        parser = _TextExtractor()
        parser.feed(text)
        parser.close()
        out = "".join(parser.parts)
    except Exception:
        # safe regex fallback
        out = re.sub(r"<[^>]+>", " ", text)
    return html_lib.unescape(out)


_WS_RE = re.compile(r"\s+")
# Keep letters/numbers (including unicode letters like umlauts) and spaces.
# We'll strip punctuation noise by replacing non-letter/number/space with space.
_KEEP_RE = re.compile(r"[^\w\s]", flags=re.UNICODE)
_UNDERSCORE_RE = re.compile(r"_+")


def normalize_text_for_hash(text: Optional[str]) -> str:
    """HTML strip + unescape + NFKC + lowercase + collapsed whitespace, preserving umlauts/accents."""
    if text is None:
        return ""
    s = str(text)
    s = _strip_html(s)
    s = html_lib.unescape(s)
    s = unicodedata.normalize("NFKC", s)
    s = s.lower()
    s = s.replace("\u00a0", " ")
    # strip punctuation noise while preserving alphanumerics and unicode letters (umlauts/accents)
    s = _KEEP_RE.sub(" ", s)
    s = _UNDERSCORE_RE.sub(" ", s)  # \w keeps underscore; treat as noise
    s = _WS_RE.sub(" ", s).strip()
    return s


def _split_paragraphs(text: str) -> List[str]:
    # Split on blank lines or block-ish newlines; keep original-ish blocks for edge detection.
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    # also split on double newlines
    parts = re.split(r"\n\s*\n+", raw)
    out: List[str] = []
    for p in parts:
        p = p.strip()
        if p:
            out.append(p)
    if not out and raw.strip():
        out = [raw.strip()]
    return out


@dataclass
class EmployerBoilerplateModel:
    """Per-employer edge-only boilerplate stripper."""
    min_docs: int = 5
    freq_threshold: float = 0.60
    min_para_chars: int = 25
    edge_head: int = 2
    edge_tail: int = 3
    safety_floor_removed_ratio: float = 0.85
    # employer_key -> set(normalized_para)
    _boilerplate: Dict[str, set[str]] = field(default_factory=dict)
    _doc_counts: Dict[str, int] = field(default_factory=dict)

    def fit(self, records: Sequence[Dict[str, Any]], *, employer_key_field: str = "canonical_employer_key", text_field: str = "description") -> "EmployerBoilerplateModel":
        by_emp: Dict[str, List[List[str]]] = {}
        for rec in records:
            emp = str(rec.get(employer_key_field) or "").strip().lower()
            if not emp:
                continue
            paras = _split_paragraphs(str(rec.get(text_field) or ""))
            norm_paras = [normalize_text_for_hash(p) for p in paras]
            norm_paras = [p for p in norm_paras if len(p) >= self.min_para_chars]
            by_emp.setdefault(emp, []).append(norm_paras)
        self._doc_counts = {k: len(v) for k, v in by_emp.items()}
        self._boilerplate = {}
        for emp, docs in by_emp.items():
            n = len(docs)
            if n < self.min_docs:
                self._boilerplate[emp] = set()
                continue
            # count edge occurrences
            edge_counts: Dict[str, int] = {}
            for norm_paras in docs:
                if not norm_paras:
                    continue
                edge_positions = set(range(min(self.edge_head, len(norm_paras))))
                for i in range(max(0, len(norm_paras) - self.edge_tail), len(norm_paras)):
                    edge_positions.add(i)
                seen_in_doc: set[str] = set()
                for idx in edge_positions:
                    p = norm_paras[idx]
                    if p not in seen_in_doc:
                        edge_counts[p] = edge_counts.get(p, 0) + 1
                        seen_in_doc.add(p)
            boiler = {p for p, c in edge_counts.items() if (c / n) >= self.freq_threshold}
            self._boilerplate[emp] = boiler
        return self

    def is_boilerplate(self, employer_key: str, normalized_paragraph: str) -> bool:
        emp = str(employer_key or "").strip().lower()
        return normalized_paragraph in self._boilerplate.get(emp, set())

    def strip(self, employer_key: str, text: Optional[str]) -> Tuple[str, Dict[str, Any]]:
        """Return (stripped_text, info)."""
        raw = str(text or "")
        emp = str(employer_key or "").strip().lower()
        boiler = self._boilerplate.get(emp, set())
        paras = _split_paragraphs(raw)
        if not paras or not boiler:
            return raw.strip(), {"boilerplate_fallback": False, "stripped_paragraphs": 0, "applied": False}

        norm_paras = [normalize_text_for_hash(p) for p in paras]
        # identify removable edge paragraphs only
        removable: set[int] = set()
        n = len(paras)
        edge_positions = list(range(min(self.edge_head, n))) + list(range(max(0, n - self.edge_tail), n))
        for idx in edge_positions:
            if len(norm_paras[idx]) >= self.min_para_chars and norm_paras[idx] in boiler:
                removable.add(idx)
        # only strip contiguous run from start and/or end
        strip_head = 0
        while strip_head < n and strip_head in removable:
            strip_head += 1
        strip_tail = n
        while strip_tail - 1 > strip_head and (strip_tail - 1) in removable:
            strip_tail -= 1
        kept = paras[strip_head:strip_tail]
        stripped_text = "\n\n".join(kept).strip()
        original_norm_len = len(normalize_text_for_hash(raw))
        stripped_norm_len = len(normalize_text_for_hash(stripped_text))
        removed_ratio = 1.0 - (stripped_norm_len / original_norm_len) if original_norm_len > 0 else 0.0
        if original_norm_len > 0 and removed_ratio > self.safety_floor_removed_ratio:
            return raw.strip(), {
                "boilerplate_fallback": True,
                "stripped_paragraphs": 0,
                "applied": False,
                "removed_ratio": removed_ratio,
            }
        stripped_count = strip_head + (n - strip_tail)
        return stripped_text, {
            "boilerplate_fallback": False,
            "stripped_paragraphs": stripped_count,
            "applied": stripped_count > 0,
            "removed_ratio": removed_ratio,
        }

    def doc_count(self, employer_key: str) -> int:
        return self._doc_counts.get(str(employer_key or "").strip().lower(), 0)


def compute_content_hash(
    title: Optional[str],
    description: Optional[str],
    location_or_city: Optional[str],
    country_iso: Optional[str],
    clearance: Optional[Sequence[str]],
) -> str:
    """Deterministic SHA-256 over canonical JSON array of normalized fields."""
    payload = [
        normalize_text_for_hash(title),
        normalize_text_for_hash(description),  # full normalized description, NOT stripped
        normalize_text_for_hash(location_or_city),
        normalize_text_for_hash(country_iso),
        sorted(set(str(x) for x in (clearance or []) if str(x).strip())),
    ]
    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=False).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()
