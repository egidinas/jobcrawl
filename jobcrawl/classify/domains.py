"""Domains: what a role's work is for (space, defence, energy ...), from the profile's `domains` list. Separate from the function (what the
person does) and the level (how senior), so the three can be filtered and sorted independently.

Each domain has an id, English and German names, a hue and colour, a pattern for the words that mark it, and the company catalogue tags
that mark it. A role's own text decides first:
its title counts three times, the first 2,000 characters of its description once. Its employer adds a prior: the catalogue entry (name, field,
tags, profile; twice, and twice more for a catalogue tag the domain lists, still below one title mention) and the employer's other roles on the board. A role gets its best domain, and a second one when that scores at least
0.6 of the first; a role with no evidence at all takes the profile's fallback (the domain with "fallback": true).

Agency/staffing firms never broadcast an employer-domain prior onto individual postings, and employers whose own roles have no dominant
domain (tied top domain or <50% share across 3+ domains) do not broadcast a `by_co` share prior either. Standard library only.
"""
import collections
import re

TITLE_WEIGHT, DESC_WEIGHT, CATALOGUE_WEIGHT, EMPLOYER_WEIGHT = 3.0, 1.0, 2.0, 0.5
SECOND = 0.6
DESC_CHARS = 2000
MIN_DOMINANT_SHARE = 0.50

_AGENCY_ARCHETYPES = frozenset({'agency', 'staffing', 'staffing_agency', 'temp_agency', 'engineering_service_provider'})
_AGENCY_TEXT_RE = re.compile(
    r'\b(ingenieurdienstleist\w*|engineering[- ]?dienstleist\w*|arbeitnehmerüberlassung|zeitarbeit|'
    r'personalvermittlung|personalberatung|personaldienstleist\w*|direktvermittlung|'
    r'staffing\s+agency|recruiting\s+agency|recruitment\s+agency)\b',
    re.I,
)


def compile_domains(domains):
    return [(d['id'], re.compile(d['pattern'], re.I) if d.get('pattern') else None) for d in domains]


def _hits(text, compiled):
    return {d: len(rx.findall(text)) for d, rx in compiled if rx is not None and text}


def score(title, desc, compiled):
    s = collections.Counter()
    for d, n in _hits(title or '', compiled).items():
        s[d] += TITLE_WEIGHT * n
    for d, n in _hits((desc or '')[:DESC_CHARS], compiled).items():
        s[d] += DESC_WEIGHT * min(n, 4)                 # a long description that repeats a word is no stronger evidence than four mentions
    return s


def company_text(entry):
    if not entry:
        return ''
    prof = entry.get('profile') or {}
    return ' '.join([entry.get('field') or '', ' '.join(entry.get('tags') or []),        # not the name: "Faculty" is an AI company
                     (prof.get('en') or '') if isinstance(prof, dict) else str(prof or '')])


def is_agency_entry(entry):
    """True when a company catalogue entry marks a staffing, recruiting, or engineering-services agency."""
    if not entry:
        return False
    if entry.get('is_agency'):
        return True
    for key in ('archetype', 'type', 'kind', 'agency_kind'):
        if str(entry.get(key) or '').strip().lower() in _AGENCY_ARCHETYPES:
            return True
    return False


def _looks_like_agency(co_rows):
    """True when sampled postings of an employer carry repeated German/EU staffing boilerplate."""
    sample = [r[2] or '' for r in co_rows[:12] if r[2]]
    if len(sample) < 2:
        return False
    hits = sum(1 for txt in sample if _AGENCY_TEXT_RE.search(txt))
    return hits >= 2 and hits / len(sample) >= 0.3


def _has_dominant_domain(counter):
    """True only when an employer's own role scores concentrate on one clear domain (never a tie or diffuse spread)."""
    pos = sorted(((d, v) for d, v in counter.items() if v > 0), key=lambda x: -x[1])
    if not pos:
        return False
    if len(pos) == 1:
        return True
    total = sum(v for _, v in pos)
    if pos[0][1] == pos[1][1]:
        return False
    if len(pos) >= 3 and pos[0][1] / total < MIN_DOMINANT_SHARE:
        return False
    return True


def classify(rows, domains, catalogue=None, agencies=None):
    """rows: [(id, title, description, company key)]; catalogue: {company key: catalogue entry};
    agencies: optional collection of company keys whose postings must not inherit an employer-domain prior.
    Returns {id: [domain, second domain or '']}."""
    if not domains:
        return {}
    compiled = compile_domains(domains)
    tagged = [(d['id'], {t.lower() for t in d.get('tags') or []}) for d in domains if d.get('tags')]
    fallback = next((d['id'] for d in domains if d.get('fallback')), domains[-1]['id'])
    own = {r[0]: score(r[1], r[2], compiled) for r in rows}
    by_co = collections.defaultdict(collections.Counter)
    rows_by_co = collections.defaultdict(list)
    for r in rows:
        if r[3]:
            by_co[r[3]].update(own[r[0]])
            rows_by_co[r[3]].append(r)
    agency_set = set(agencies or ())
    prior = {}
    for co, c in by_co.items():
        entry = (catalogue or {}).get(co)
        # Agencies / staffing firms never broadcast employer-level domain onto individual postings.
        if co in agency_set or is_agency_entry(entry) or _looks_like_agency(rows_by_co[co]):
            continue
        p = collections.Counter()
        if _has_dominant_domain(c):
            t = sum(c.values()) or 1.0
            p.update({d: EMPLOYER_WEIGHT * 10 * v / t for d, v in c.items()})       # the employer's roles, as shares
        for d, n in _hits(company_text(entry), compiled).items():
            p[d] += CATALOGUE_WEIGHT * min(n, 3)
        ctags = {t.lower() for t in (entry or {}).get('tags') or []}
        for d, tags in tagged:                          # the catalogue's own tags, matched exactly ("space" is a tag there, not an idiom)
            if ctags & tags:
                p[d] += CATALOGUE_WEIGHT                # below one title mention (TITLE_WEIGHT): the role's own text decides first
        prior[co] = p
    out = {}
    for r in rows:
        s = own[r[0]] + prior.get(r[3], collections.Counter())
        best = [d for d, v in s.most_common(2) if v > 0]
        if not best:
            out[r[0]] = [fallback, '']
            continue
        second = best[1] if len(best) > 1 and best[1] != fallback and s[best[1]] >= SECOND * s[best[0]] else ''   # the fallback is never a second domain
        out[r[0]] = [best[0], second]
    return out
