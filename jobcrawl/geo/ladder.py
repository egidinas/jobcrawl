"""The place ladder: the place of a role, rung by rung, each role recording which rung gave it (place_source). See docs/PLACES.md.

    1 field      every place string the reader's list or feed offers (location, additional locations, offices, address), kept raw; a name the
                 geocoder does not know is stored raw in `unresolved`, never dropped
    2 page       the job's own page or detail endpoint (crawler/place-backfill.mjs: JobPosting jobLocation, microdata, labelled text, the
                 provider's detail record) and the posting's own address (/job/<town>/...)
    3 text       known place names in the title and the description: "Standort:", "Location:", "Arbeitsort", "based in <City>", a city after a
                 dash in the title, the gazetteer's towns and the employer's own sites; word-boundary matching on a precomputed phrase index
    4 model      a small decision model for the rest: designed and measured here (residual), not trained or called (docs/PLACES.md)
    5 inferred   last resort: the dominant site of the same employer's (and unit's) placed roles; probable, never a stated place

A role counts for the FIRST place it names (owner 2026-12-10); the others are `additional_places` and count for nothing. An inferred place
is flagged inferred + probable: scopes and regions treat it as no place, and city statistics never count it as stated.

    python -I -m jobcrawl.geo.ladder --data <crawl data dir> [--measure] [--limit N]
"""
import argparse
import collections
import csv
import hashlib
import html
import json
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import unquote, urlparse

from jobcrawl.geo import geo

SOURCES = ('field', 'page', 'text', 'model', 'inferred')

# Texts that say "no place": the field is empty for our purposes
NOT_STATED = re.compile(r'^\s*(?:\?|unspecified|not stated|location not stated|n/?a|tbd|multiple locations?|various|ospecificerad arbetsort|nicht angegeben|keine angabe|'
                        r'\d+\s+(?:locations?|standorte?|sites?))\s*$', re.I)

# Inference thresholds (rung 5). A unit is a department or subsidiary when the rows carry one, else the employer.
INFER_MIN_ROLES = 5        # placed (stated) roles the employer must have
INFER_MIN_SHARE = 0.6      # share of those at the dominant site
INFER_MIN_LEAD = 2.0       # dominant site count / runner-up count


def provider_of(url):
    """The board vendor of a posting address (host patterns), else the registrable host: for the baseline and the per-provider tables."""
    h = urlparse(url or '').netloc.lower()
    for k, n in (('myworkdayjobs', 'workday'), ('myworkdaysite', 'workday'), ('successfactors', 'successfactors'), ('personio', 'personio'), ('teamtailor', 'teamtailor'),
                 ('greenhouse', 'greenhouse'), ('lever.co', 'lever'), ('recruitee', 'recruitee'), ('smartrecruiters', 'smartrecruiters'), ('ashbyhq', 'ashby'),
                 ('softgarden', 'softgarden'), ('icims', 'icims'), ('workable', 'workable'), ('join.com', 'join'), ('oraclecloud', 'oracle'),
                 ('eightfold', 'eightfold'), ('bamboohr', 'bamboohr'), ('reachmee', 'reachmee'), ('europa.eu', 'eures')):
        if k in h:
            return n
    return 'host:' + '.'.join(h.split('.')[-2:])


# ---------------------------------------------------------------------------------------------------- rungs 1 and 2
def raw_pieces(text):
    """The raw place strings of a location text (split at ; | / - and "or"), without noise: what is kept when the geocoder knows none."""
    text = html.unescape(text or '')
    if NOT_STATED.match(text):
        return []
    out = []
    for p in geo.STRONG_SPLIT.split(text):
        p = p.strip(' ,.-')
        if p and not NOT_STATED.match(p) and geo.NOISE_RE.sub(' ', geo.REMOTE_RE.sub(' ', p)).strip(' ,.-¦'):
            out.append(p)
    return out


def unresolved_of(text):
    """The raw pieces of a text that the geocoder cannot place (they stay in the record, flagged unresolved)."""
    return [p for p in raw_pieces(text) if not geo.resolve(p)['places']]


def read_field(location):
    """Rung 1: the geo of the location text (nuts codes included), or an empty geo."""
    text = '' if NOT_STATED.match(location or '') else (location or '')
    g = geo.resolve(text)
    if g['level'] in ('country', 'continent', 'none') and '(' in text:
        gn = geo.nuts_place(text)
        if gn and all(p['country'] in ('', gn['places'][0]['country']) for p in g['places']):
            g = dict(gn, remote=g.get('remote', False))
    return g


def _has_place(g):
    return _first_place(g) is not None


_SEG_WORDS = re.compile(r'[^\W_]+', re.U)


def url_place(url, known=None):
    """The place a posting's own address names: Workday's /job/<location>/, a SuccessFactors address that starts with the town (geo.from_url), and
    the segment after /job/ or /jobs/ that is exactly a town ("/job/ulm/lagerleiter...", "/job/Lowell-Massachusetts-US/..."). None for none."""
    g = geo.from_url(url, known)
    if g:
        return g
    path = urlparse(url or '').path
    m = re.search(r'/jobs?/([^/?#]+)/[^/?#]+', path)
    if not m or re.search(r'\d', m.group(1)):
        return None
    words = _SEG_WORDS.findall(unquote(m.group(1)))
    if not words:
        return None
    cands = []
    if len(words) >= 3 and len(words[-1]) == 2 and words[-1].isupper():   # City-Region-CC
        cands += [f"{' '.join(words[:k])}, {' '.join(words[k:-1])}, {words[-1]}" for k in range(1, len(words) - 1)]
    cands.append(' '.join(words))
    for c in cands:
        if len(words) == 1 and not geo._exact_town(c, gazetteer=True):
            continue
        g = geo.resolve(c)
        if g['places'] and g['places'][0]['city']:
            return dict(g, basis='url', url_text=c)
    return None


def read_page(places, url='', known=None):
    """Rung 2: the geo of what the job's own page states (a list of raw strings from crawler/place-backfill.mjs) or, failing that, its address."""
    g = geo.resolve(' | '.join(places))
    if _has_place(g):
        return dict(g, basis='page')
    fallback = url_place(url, known)
    return dict(fallback, remote=g['remote'] or fallback['remote']) if fallback else g


# ---------------------------------------------------------------------------------------------------- rung 3
_COMMON = {'mobile', 'reading', 'split', 'nice', 'bath', 'lead', 'sale', 'power', 'security', 'marketing', 'sales', 'vision', 'independence', 'enterprise',
           'commerce', 'orange', 'victoria', 'surprise', 'mesa', 'normal', 'young', 'rock', 'union', 'work', 'house', 'wells', 'jackson', 'burns', 'chance',
           'liberty', 'hudson', 'florence', 'houston', 'phoenix', 'mission', 'garden', 'grand', 'central', 'north', 'south', 'east', 'west', 'bank', 'bad',
           'mitte', 'berg', 'tal', 'see', 'hall', 'stein', 'marl', 'mainz am', 'essen', 'ham', 'bonn am'} | geo._WEAK_PLACE_WORDS | geo._TITLE_WORD_TOWNS
_COMMON -= {'florence', 'houston', 'phoenix', 'hudson', 'essen'}   # real cities that are not words a posting uses otherwise (Essen is a German city and a verb)
_COMMON |= {'essen', 'engineer', 'gateway', 'manager', 'born', 'haar', 'kent', 'fully', 'initially'}


def _fold(s):
    return unicodedata.normalize('NFKD', str(s).replace('ß', 'ss').replace('ẞ', 'SS')).encode('ascii', 'ignore').decode('ascii')


_TOKEN = re.compile(r'[A-Za-z0-9]+')
_MAXN = 4


def _phrase(s):
    return ' '.join(_TOKEN.findall(_fold(s).lower()))


class TextIndex:
    """Precomputed phrase tables for the text rung: hand = the hand-written city table (cities the crawl names), gaz = the GeoNames gazetteer
    (anchored contexts only), plus an optional per-employer table of its own sites. Matching is word-boundary n-gram lookup (n <= 4): linear
    in the text, no regular-expression backtracking."""

    def __init__(self):
        self.hand = {}
        for k in geo._CITY_ALIAS:
            ph = _phrase(k)
            if len(ph) >= 3 and ph not in _COMMON and ph not in geo._COUNTRY_ALIAS and ph not in geo._ISO2_AMBIGUOUS:
                self.hand[ph] = k
        self.gaz = {}
        for k in geo.GAZ:
            ph = _phrase(k)
            if len(ph) >= 5 and ph not in _COMMON and ph not in self.hand:
                self.gaz[ph] = k
        self.broad = {}   # country and state names: title and anchored contexts only
        for k in list(geo._COUNTRY_ALIAS) + list(geo._STATE_ALIAS):
            ph = _phrase(k)
            if len(ph) >= 4 and ph not in _COMMON and ph not in self.hand:
                self.broad[ph] = k

    def tokens(self, text):
        folded = _fold(html.unescape(text or ''))
        return [(m.group(0), m.start()) for m in _TOKEN.finditer(folded)]

    def scan(self, text, tables, capital=True):
        """[(token position, phrase, table name)] of the longest known phrases, left to right, no overlaps. tables: [(name, dict)] in priority order."""
        toks = self.tokens(text)
        low = [t.lower() for t, _ in toks]
        out, i = [], 0
        while i < len(toks):
            hit = None
            for n in range(min(_MAXN, len(toks) - i), 0, -1):
                ph = ' '.join(low[i:i + n])
                for name, table in tables:
                    if ph in table:
                        if capital and not toks[i][0][0].isupper():
                            continue
                        hit = (n, ph, name)
                        break
                if hit:
                    break
            if hit:
                out.append((toks[i][1], hit[1], hit[2]))
                i += hit[0]
            else:
                i += 1
        return out


_ANCHOR_LABEL = re.compile(r'\b(?:standorte?|arbeitsorte?|einsatzorte?|dienstorte?|t[aä]tigkeitsorte?|ort|locations?|work\s*location|job\s*location|place\s+of\s+work|'
                           r'office\s*location|lieu\s+de\s+travail|arbetsort|arbeitsplatz|einsatzgebiet|dein\s+arbeitsort|ihr\s+arbeitsort)\s*[:：]\s*([^\n|•·;]{2,70})', re.I)
_ANCHOR_PHRASE = re.compile(r'(?:based\s+in|located\s+in|standort\s+(?:ist\s+)?in|arbeitsort\s+ist|your\s+place\s+of\s+work\s+is\s+in|office\s+in|am\s+standort|'
                            r'am\s+standort\s+in|in\s+unserem\s+(?:b[uü]ro|werk)\s+in)\s+([A-ZÄÖÜ][^\n|•·;,.]{2,40})')
_ROLE_NOISE = re.compile(r'\((?:m|w|f|d|x|gn|all|[mwfdx]\s*/\s*[mwfdx])[^)]*\)|\bm/w/d\b|\bw/m/d\b|\bf/m/d\b', re.I)


def body_of(jd_text):
    """The description of a saved jd file (<data>/jd/<hash>.md): everything after its header block."""
    t = jd_text or ''
    if t.startswith('# ') and '- URL:' in t[:1500]:
        m = re.search(r'- First seen:[^\n]*\n', t)
        if m:
            return t[m.end():].lstrip('\n')
    return t


def _first_place(g):
    if not g or not g['places']:
        return None
    p = g['places'][0]
    return p if any(_pkey(p)) else None


def _pkey(p):
    return (p['city'], p['area'], p['state'], p['country'], p['continent'])


def _resolve_phrase(ph, cache={}):
    if ph not in cache:
        g = geo.resolve(ph)
        cache[ph] = g['places'][0] if g['places'] else None
    return cache[ph]


def text_places(title, desc, index, sites=None, head=2500, window=8000):
    """Rung 3: [(kind, position, place)] in the order named. kind: 'anchor' (a label or phrase says where), 'title' (a place in the title),
    'site' (an employer's own site in the text), 'body' (a known city in the description head). sites: {phrase: place} learned from the employer's
    own placed roles."""
    hits = []
    desc = body_of(desc)[:window]
    for rx in (_ANCHOR_LABEL, _ANCHOR_PHRASE):
        for m in rx.finditer(desc):
            g = geo.resolve(re.sub(r'\s*\((?:[^)]*)\)\s*$', '', m.group(1)).strip(' ,.-'))
            p = _first_place(g)
            if p and (p['city'] or p['area'] or p['state'] or p['country']):
                hits.extend(('anchor', m.start(), place) for place in g['places'])
    t = _ROLE_NOISE.sub(' ', title or '')
    # a title names a place with the hand table and the country and state names anywhere; a gazetteer town only as a whole segment after a
    # separator ("Engineer - Toulouse", "Technician | Évry"), since a gazetteer word such as "Engineer" (a village in Kenya) is also a role word
    for pos, ph, name in index.scan(t, [('hand', index.hand), ('broad', index.broad)]):
        p = _resolve_phrase(ph)
        if p and (p['city'] or p['area'] or name == 'broad'):
            hits.append(('title', pos, p))
    off = 0
    for k, seg in enumerate(re.split(r'(\s[-–—|/]\s|[(),:])', t)):
        if k % 2 == 0 and off and 5 <= len(seg.strip()) <= 40:
            ph = _phrase(seg)
            if ph in index.gaz and seg.strip()[:1].isupper():
                p = _resolve_phrase(ph)
                if p and p['city']:
                    hits.append(('title', off, p))
        off += len(seg)
    own = dict(index.hand)
    site_tab = [('site', sites)] if sites else []
    for pos, ph, name in index.scan(desc[:head], site_tab + [('hand', own)]):
        p = sites[ph] if name == 'site' else _resolve_phrase(ph)
        if p and (p['city'] or p['area']):
            hits.append(('site' if name == 'site' else 'body', 10 ** 6 + pos, p))
    return hits


def pick_text(hits):
    """The first place named, from the hits that are reliable: the best kind, then the earliest position. -> (place, additional places, kind) or None.
    Kinds in order of trust: anchor (a label or phrase says where), title (a place in the title), site (an employer's own site in the description
    head, taken only when it is the one site named there: a description that lists several sites is company boilerplate, not the role's place).
    A bare known city in the description ('body') is never taken: measured at about 30 % right, it is a feature for the decision model."""
    sure = [h for h in hits if h[0] in ('anchor', 'title')]
    sites = [h for h in hits if h[0] == 'site']
    if not sure and len({_pkey(h[2]) for h in sites}) == 1:
        sure = sites[:1]
    if not sure:
        return None
    order = {'anchor': 0, 'title': 1, 'site': 2}
    best = min(sure, key=lambda h: (order[h[0]], h[1]))
    seen = {_pkey(best[2])}
    more = []
    for kind, pos, p in sorted(hits, key=lambda h: h[1]):
        k = _pkey(p)
        if kind == 'body' or k in seen or (kind != 'anchor' and p['country'] == best[2]['country'] and not p['city'] and not p['area']):
            continue
        seen.add(k)
        more.append(p)
    return best[2], more[:4], best[0]


def read_text(title, desc, index, sites=None):
    """Rung 3: a geo from the text, with basis 'text:<kind>', or None."""
    got = pick_text(text_places(title, desc, index, sites))
    if not got:
        return None
    first, more, kind = got
    return {'places': [first] + more, 'primary': first, 'remote': False, 'inferred': False, 'level': 'city' if first['city'] else 'area' if first['area'] else 'state' if first['state'] else 'country',
            'basis': 'text:' + kind}


# ---------------------------------------------------------------------------------------------------- rung 5
def _dominant_site(counts):
    n = sum(counts.values())
    if n < INFER_MIN_ROLES:
        return None
    (top, tn), *rest = counts.most_common(2)
    second = rest[0][1] if rest else 0
    if top[0] and tn / n >= INFER_MIN_SHARE and (not second or tn / second >= INFER_MIN_LEAD):
        return top, tn / n, n
    return None


def infer_sites(rows, key=lambda r: r.get('unit') or r['company']):
    """{unit: (city place, share, n)}. All stated primary places count toward the minimum,
    denominator and runner-up, including places stated only at a broader level."""
    by = collections.defaultdict(collections.Counter)
    place_of = {}
    for r in rows:
        p = r.get('place')
        if not p or not any(_pkey(p)):
            continue
        k = _pkey(p)
        by[key(r)][k] += 1
        place_of[k] = p
    out = {}
    for u, c in by.items():
        site = _dominant_site(c)
        if site:
            top, share, n = site
            out[u] = (place_of[top], share, n)
    return out


# ---------------------------------------------------------------------------------------------------- one role
def place_role(row, index, details=None, sites=None, known=None):
    """The place of one role by rungs 1 to 3. row: {url, company, title, location, description}; details: {url: {places, remote}} (also accepts raw place lists);
    sites: {company: {phrase: place}}. Returns {'geo', 'place_source', 'additional_places', 'unresolved', 'raw', 'probable'}; place_source is None
    when no rung found a place (the caller may run rung 5, infer_sites)."""
    loc = row.get('location') or ''
    raw = raw_pieces(loc)
    g1 = read_field(loc)
    un = [p for p in raw if not geo.resolve(p)['places']]
    res = {'geo': None, 'place_source': None, 'additional_places': [], 'unresolved': un, 'raw': raw, 'probable': False}
    coarse = None
    if _has_place(g1):
        fp = _first_place(g1)
        if fp['city'] or fp['area']:
            return _done(res, g1, 'field')
        coarse = g1
    detail = (details or {}).get(row.get('url'), [])
    page_places = detail.get('places', []) if isinstance(detail, dict) else detail
    un.extend(p for text in page_places for p in unresolved_of(text))
    res['unresolved'] = list(dict.fromkeys(un))
    g2 = read_page(page_places, row.get('url', ''), known)
    remote = g1['remote'] or g2['remote'] or (isinstance(detail, dict) and detail.get('remote') is True)
    if _has_place(g2) and _refines(g2, coarse):
        return _done(res, dict(g2, remote=remote), 'page', coarse)
    g3 = read_text(row.get('title', ''), row.get('description', ''), index, (sites or {}).get(row.get('company')))
    if g3 and _refines(g3, coarse):
        return _done(res, dict(g3, remote=remote or g3['remote']), 'text', coarse)
    if coarse:
        return _done(res, dict(coarse, remote=remote), 'field')
    res['geo'] = dict(g1, remote=True) if remote else None
    return res


def _refines(g, coarse):
    """A finer place from a later rung is taken when the field named none, or named only a state, country or continent that the finer place lies in."""
    if not coarse:
        return True
    a, b = _first_place(coarse), _first_place(g)
    if not b or not (b['city'] or b['area']):
        return False
    return ((not a['continent'] or a['continent'] == b['continent'])
            and (not a['country'] or a['country'] == b['country'])
            and (not a['state'] or a['state'] == b['state']))   # an unknown state proves nothing: the stated one stays


def _done(res, g, source, coarse=None):
    places = {}
    for p in g['places'][:1] + (coarse['places'][1:] if coarse else []) + g['places'][1:]:
        places.setdefault(_pkey(p), p)
    primary, *additional = places.values()
    additional = additional[:4]
    res['geo'] = dict(g, primary=primary, place_source=source, additional_places=additional, places=[primary], inferred=False)
    res['place_source'] = source
    res['additional_places'] = additional
    return res


def inferred_geo(place, share, n):
    """The geo record of an inferred place: flagged inferred and probable, so scopes and regions read it as no stated place."""
    return {'places': [place], 'primary': place, 'remote': False, 'inferred': True, 'probable': True, 'level': 'city', 'place_source': 'inferred',
            'additional_places': [], 'basis': f'siblings:{n}@{share:.2f}'}


def record(res):
    """The feed record of a role: geo.compact of its geo (p counted place, a additional places, s rung, u unresolved raw strings, pr probable)."""
    g = dict(res['geo'] or {'places': []})
    if res['unresolved']:
        g['unresolved'] = res['unresolved']
    if res.get('probable'):
        g['probable'] = True
    return geo.compact(g)


# ---------------------------------------------------------------------------------------------------- the crawl data directory
SITE_MIN_ROLES = 2   # a city is a site of an employer when at least this many of its roles state it (one role alone would only match itself)


def learn_sites(rows, field):
    """{company: {phrase: place}}: the cities the employer's own roles state (rung 1), spelled in English and German; the text rung's own-site table."""
    cnt = collections.defaultdict(collections.Counter)
    pl = {}
    for r in rows:
        p = field[r['url']][1]
        if p and p['city']:
            cnt[r['company']][_pkey(p)] += 1
            pl[_pkey(p)] = p
    sites = collections.defaultdict(dict)
    for co, c in cnt.items():
        for k, n in c.items():
            if n >= SITE_MIN_ROLES:
                p = pl[k]
                for nm in {p['city'], geo.CITY_DE.get(p['city'], p['city'])}:
                    sites[co].setdefault(_phrase(nm), p)
    return sites


def measure_infer(data, say=print):
    """Leave-one-out test of rung 5: each role with a stated city is hidden, the dominant site of the employer's OTHER stated roles (the
    thresholds above) is compared with the truth: how many roles get an inferred place, and how often its city and its country are right."""
    rows = load_history(Path(data))
    cnt = collections.defaultdict(collections.Counter)
    truth = []
    for r in rows:
        p = _first_place(read_field(r.get('location', '')))
        if p:
            cnt[r['company']][_pkey(p)] += 1
            if p['city']:
                truth.append((r['company'], _pkey(p)))
    got = ok_city = ok_cc = 0
    for co, k in truth:
        c = cnt[co]
        c[k] -= 1
        site = _dominant_site(c)
        if site:
            top, _, _ = site
            got += 1
            ok_city += top[0] == k[0] and top[3] == k[3]
            ok_cc += top[3] == k[3]
        c[k] += 1
    say(f"measure[infer]: {len(truth)} roles with a stated city; inferred for {got} ({100 * got / max(1, len(truth)):.1f} %), city right {100 * ok_city / max(1, got):.1f} %, "
        f"country right {100 * ok_cc / max(1, got):.1f} %")


def measure_text(data, sample=20000, say=print):
    """Hold-out test of rung 3 on roles whose own field names a city: hide the field, read title and description, compare. Per kind of hit:
    n, how many roles got a hit (recall), how often the city and the country agree with the field (precision)."""
    import random
    data = Path(data)
    rows = load_history(data)
    field = {r['url']: (None, _first_place(read_field(r.get('location', '')))) for r in rows}
    ok = [r for r in rows if field[r['url']][1] and field[r['url']][1]['city'] and (data / 'jd' / jd_name(r['url'])).exists()]
    random.Random(7).shuffle(ok)
    ok = ok[:sample]
    by_co = collections.defaultdict(list)
    for r in rows:
        by_co[r['company']].append(r)
    index = TextIndex()
    res = collections.defaultdict(collections.Counter)
    for r in ok:
        truth = field[r['url']][1]
        desc = (data / 'jd' / jd_name(r['url'])).read_text(encoding='utf-8', errors='replace')[:12000]
        # the employer's sites from its OTHER roles only: the evaluated role's own (hidden) place must not help find itself
        others = learn_sites([o for o in by_co[r['company']] if o['url'] != r['url']], field)
        for mode, st in (('no sites', None), ('with sites', others.get(r['company']))):
            got = pick_text(text_places(r['title'], desc, index, st))
            c = res[mode]
            c['roles'] += 1
            if got:
                first, _more, kind = got
                c['hit'] += 1
                c['hit_' + kind] += 1
                if first['country'] == truth['country']:
                    c['country_ok'] += 1
                    c['country_ok_' + kind] += 1
                if first['city'] == truth['city'] and first['country'] == truth['country']:
                    c['city_ok'] += 1
                    c['city_ok_' + kind] += 1
    for mode, c in res.items():
        say(f"measure[{mode}]: {c['roles']} roles with a stated city; text hit {c['hit']} ({100 * c['hit'] / max(1, c['roles']):.1f} %), "
            f"country right {100 * c['country_ok'] / max(1, c['hit']):.1f} %, city right {100 * c['city_ok'] / max(1, c['hit']):.1f} %")
        for k in ('anchor', 'title', 'site', 'body'):
            if c['hit_' + k]:
                say(f"   {k:7} n={c['hit_' + k]:6} country right {100 * c['country_ok_' + k] / c['hit_' + k]:5.1f} %  city right {100 * c['city_ok_' + k] / c['hit_' + k]:5.1f} %")
    return res

def jd_name(url):
    return hashlib.sha1(url.encode('utf-8')).hexdigest()[:10] + '.md'


def load_history(data):
    csv.field_size_limit(min(sys.maxsize, 2 ** 31 - 1))
    rows = []
    with open(Path(data) / 'scan-history.tsv', encoding='utf-8', newline='') as fh:
        for r in csv.DictReader(fh, delimiter='\t', quoting=csv.QUOTE_NONE):
            if r.get('status') == 'open':
                rows.append(r)
    return rows


def run(data, limit=0, details_path=None, jd_dir=None, say=print):
    """Rungs 1 to 3 and 5 over every open role of a crawl data directory. -> (records {url: compact}, stats)."""
    data = Path(data)
    rows = load_history(data)
    if limit:
        rows = rows[:limit]
    det = {}
    dp = Path(details_path) if details_path else data / 'place-detail.json'
    if dp.exists():
        det = {u: v for u, v in json.loads(dp.read_text(encoding='utf-8')).items() if v.get('ok')}
    say(f'ladder: {len(rows)} open roles, {len(det)} page reads, building the text index')
    index = TextIndex()
    jd = Path(jd_dir) if jd_dir else data / 'jd'
    # employer sites learned from roles whose own field names a city
    field = {}
    for r in rows:
        g = read_field(r.get('location', ''))
        p = _first_place(g)
        field[r['url']] = (g, p)
    sites = learn_sites(rows, field)
    stats = collections.defaultdict(collections.Counter)
    out, placed, comp = {}, [], {}
    for i, r in enumerate(rows, 1):
        g, p = field[r['url']]
        comp[r['url']] = r['company']
        if p and (p['city'] or p['area']):
            res = place_role(r, index, det, None)   # rung 1 settles it: no description is read
        else:
            f = jd / jd_name(r['url'])
            r = dict(r, description=f.read_text(encoding='utf-8', errors='replace')[:12000] if f.exists() else '')
            res = place_role(r, index, det, sites)
        out[r['url']] = res
        if res['place_source']:
            placed.append({'company': r['company'], 'place': _first_place(res['geo']), 'src': res['place_source']})
        if i % 20000 == 0:
            say(f'ladder: {i}/{len(rows)} roles read')
    # rung 5: only for roles no rung placed, from the units whose stated roles sit at one dominant site
    units = infer_sites([x for x in placed if x['src'] in ('field', 'page', 'text')])
    for url, res in out.items():
        if res['place_source'] is None and comp[url] in units:
            pl, share, n = units[comp[url]]
            remote = bool((res['geo'] or {}).get('remote'))
            res['geo'], res['place_source'], res['probable'] = dict(inferred_geo(pl, share, n), remote=remote), 'inferred', True
    for url, res in out.items():
        c = stats[provider_of(url)]
        c['total'] += 1
        coarse = res['place_source'] == 'field' and not (field[url][1] and (field[url][1]['city'] or field[url][1]['area']))
        c['field_coarse' if coarse else (res['place_source'] or 'none')] += 1
        if res['unresolved']:
            c['unresolved_raw'] += 1
    return {u: record(r) for u, r in out.items()}, stats


def table(stats):
    heads = ['provider', 'total', 'field', 'field_coarse', 'page', 'text', 'inferred', 'none', 'unresolved_raw']
    lines = ['| ' + ' | '.join(heads) + ' |', '|' + '---|' * len(heads)]
    for prov, c in sorted(stats.items(), key=lambda kv: -(kv[1]['none'] + kv[1]['field_coarse']))[:30]:
        lines.append('| ' + ' | '.join([prov] + [str(c[h]) for h in heads[1:]]) + ' |')
    return '\n'.join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--details', default='', help='place-detail.json of crawler/place-backfill.mjs (default <data>/place-detail.json)')
    ap.add_argument('--jd', default='', help='the description folder (default <data>/jd)')
    ap.add_argument('--out', default='')
    ap.add_argument('--measure', action='store_true', help='hold-out precision of the text rung instead of the full run')
    a = ap.parse_args()
    if a.measure:
        measure_text(a.data, say=lambda m: print(m, flush=True))
        measure_infer(a.data, say=lambda m: print(m, flush=True))
        return 0
    recs, stats = run(a.data, a.limit, a.details or None, a.jd or None, say=lambda m: print(m, flush=True))
    tot = collections.Counter()
    for c in stats.values():
        tot.update(c)
    print(f"ladder: result {tot['total']} roles: field {tot['field']} (+{tot['field_coarse']} state or country only), page {tot['page']}, text {tot['text']}, inferred {tot['inferred']}, none {tot['none']}, raw name unresolved {tot['unresolved_raw']}", flush=True)
    print(table(stats), flush=True)
    if a.out:
        Path(a.out).write_text(json.dumps(recs, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
        print(f'ladder: wrote {len(recs)} records to {a.out}', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
