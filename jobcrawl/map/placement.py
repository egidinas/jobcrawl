"""Placement of a posting below its country when the site resolver (role-sites.json) gives no point: the NUTS codes of the location field
(EURES), the location field itself, the posting's text (labelled lines such as "Standort:", a postcode with its town, the title's "in <town>"),
and the employer's own places (its main site learned from its placed roles, its headquarters). Owner task 2026-11-30 "massively reduce
unlocated roles".

Every placement says how it was found:
  b  the rule (a fixed vocabulary, one value per rule, so a hand-check gives the error rate per rule):
       nuts3 / nuts_state                      a NUTS code in the location field (all codes in one district / one state)
       text_city / text_state                  the location field names one city / one state
       text_city_gn                            ... a town the board's gazetteer lacks, from GeoNames cities1000 (unique name, or 5x the next by population)
       text_postcode                           ... a postcode with its town (GeoNames postal codes)
       desc_label / desc_postcode / title_city the posting's text: a "Standort:"-type line, a postcode with its town, the title's "in <town>"
       nuts3_company_site                      a NUTS3 district in which the employer has exactly one known site: that site
       company_main_site                       the employer's main site in the country (>= MAIN_SHARE of its exactly placed roles there)
       company_hq                              the employer's headquarters in the posting's country (direct employers with no other comparable site there)
  pb exact | inferred | hq   (the map draws inferred and hq differently)
  s1 the state: NUTS1 code in NUTS countries with more than one NUTS1 region (DE2 = Bavaria), ISO 3166-2 in the US (US-CA); None if unknown.

Agencies and aggregators (employer kind staffing / aggregator, or no company id) never get the company's places: their offices are not the job's.
Data: jobcrawl/geo/nuts.tsv.gz (Eurostat GISCO NUTS 2024 + 2021, (c) EuroGeographics), jobcrawl/geo/postcodes.tsv.gz (GeoNames, CC BY 4.0).
"""
import gzip
import hashlib
import math
import os
import re
from collections import Counter, defaultdict

from jobcrawl.geo import geo

GEO_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'geo')
MAIN_SHARE = 0.8          # owner: "one site with at least 80% of them counts as the main site"
MAIN_MIN = 3              # ... of at least this many exactly placed roles in the country
SITE_KM = 25.0            # two places closer than this are the same site cluster
PB = {'exact', 'inferred', 'hq'}

BASIS_PB = {'nuts3': 'exact', 'nuts_state': 'exact', 'text_city': 'exact', 'text_city_gn': 'exact', 'text_postcode': 'exact', 'text_state': 'exact', 'desc_label': 'inferred', 'desc_postcode': 'inferred',
            'title_city': 'inferred', 'nuts3_company_site': 'inferred', 'company_main_site': 'inferred', 'company_hq': 'hq'}

# placement basis of the site resolver's own bases (role-sites.json 'b'): the posting names the place -> exact; a rule picked a site -> inferred
_RESOLVER_EXACT = ('(city)', '(postcode)', '(nuts3_city:city)', 'posting_place', 'mcf_postal')


def pb_of_resolver(b):
    b = b or ''
    if any(t in b for t in _RESOLVER_EXACT) and 'city_near' not in b:
        return 'exact'
    return 'inferred'


_DE_STATE_NUTS1 = {'Baden-Württemberg': 'DE1', 'Bavaria': 'DE2', 'Berlin': 'DE3', 'Brandenburg': 'DE4', 'Bremen': 'DE5', 'Hamburg': 'DE6', 'Hesse': 'DE7',
                   'Mecklenburg-Western Pomerania': 'DE8', 'Lower Saxony': 'DE9', 'North Rhine-Westphalia': 'DEA', 'Rhineland-Palatinate': 'DEB',
                   'Saarland': 'DEC', 'Saxony': 'DED', 'Saxony-Anhalt': 'DEE', 'Schleswig-Holstein': 'DEF', 'Thuringia': 'DEG'}
_US_STATE = {name: ab for ab, name in (x.strip().split(' ', 1) for x in geo._US_STATES.split(';'))}
_NUTS_CC = {'EL': 'GR', 'UK': 'GB'}


def _fold(s):
    return geo._norm(s or '')


def km(a_lat, a_lon, b_lat, b_lon):
    p = math.pi / 180
    h = math.sin((b_lat - a_lat) * p / 2) ** 2 + math.cos(a_lat * p) * math.cos(b_lat * p) * math.sin((b_lon - a_lon) * p / 2) ** 2
    return 12742.0 * math.asin(math.sqrt(min(1.0, h)))


class Nuts:
    """NUTS codes (2024, plus 2021 codes dropped in 2024): code -> (level, name, lat, lon)."""
    def __init__(self, path=os.path.join(GEO_DIR, 'nuts.tsv.gz')):
        self.t = {}
        with gzip.open(path, 'rt', encoding='utf-8') as fh:
            next(fh)
            for line in fh:
                c = line.rstrip('\n').split('\t')
                self.t[c[0]] = (int(c[1]), c[2], float(c[3]), float(c[4]))
        n1 = Counter(self.cc(k) for k, v in self.t.items() if v[0] == 1)
        self.multi_state = {cc for cc, n in n1.items() if n > 1}     # countries whose NUTS1 regions are real states (DE, AT, FR, ...)

    @staticmethod
    def cc(code):
        return _NUTS_CC.get(code[:2], code[:2])

    def get(self, code):
        return self.t.get(code)

    def s1(self, code):
        """The state (NUTS1) of a code, or None in a country with a single NUTS1 region."""
        if not code or len(code) < 3 or self.cc(code) not in self.multi_state:
            return None
        return code[:3] if code[:3] in self.t else None


class Postcodes:
    """GeoNames postal codes of DE, AT and CH: (cc, postcode) -> [(folded place, lat, lon)]."""
    def __init__(self, path=os.path.join(GEO_DIR, 'postcodes.tsv.gz')):
        self.t = defaultdict(list)
        with gzip.open(path, 'rt', encoding='utf-8') as fh:
            next(fh)
            for line in fh:
                c = line.rstrip('\n').split('\t')
                self.t[(c[0], c[1])].append((_fold(c[2]), float(c[4]), float(c[5])))

    def point(self, cc, pc):
        """the mean point of a postcode's places (a register seat whose town text does not fit its postcode: the postcode wins)"""
        rows = self.t.get((cc, pc))
        if not rows:
            return None
        return round(sum(r[1] for r in rows) / len(rows), 4), round(sum(r[2] for r in rows) / len(rows), 4)

    def match(self, cc, pc, town):
        """The point of postcode pc if the town text names one of its places (first word match), else None."""
        rows = self.t.get((cc, pc))
        if not rows:
            return None
        t = _fold(town)
        if not t:
            return None
        w = t.split()[0]
        for place, lat, lon in rows:
            if place == t or place.startswith(t) or t.startswith(place) or place.split()[0] == w:
                return lat, lon
        return None


class Cities:
    """GeoNames places (cities.tsv.gz): folded name -> [(cc, lat, lon, population)]; the fallback for towns the board's gazetteer lacks."""
    def __init__(self, path=os.path.join(GEO_DIR, 'cities.tsv.gz')):
        self.t = defaultdict(list)
        if os.path.exists(path):
            with gzip.open(path, 'rt', encoding='utf-8') as fh:
                next(fh)
                for line in fh:
                    c = line.rstrip('\n').split('\t')
                    self.t[c[0]].append((c[1], float(c[2]), float(c[3]), int(c[4])))

    def one(self, name, cc=''):
        """(cc, lat, lon) of the place this name means: the only one (in cc, when given), or the largest if 5x the next; else None"""
        c = self.t.get(geo._norm(name))
        if not c:
            return None
        if cc:
            c = [x for x in c if x[0] == cc]
        if not c:
            return None
        c = sorted(c, key=lambda x: -x[3])
        if len(c) == 1 or c[0][3] >= 5 * max(c[1][3], 1):
            return c[0][0], c[0][1], c[0][2]
        return None


_SEG = re.compile(r'\s*(?:\||;| / |/| or | und | and |,|·| - )\s*')


NUTS_IN_TEXT = re.compile(r'\(([A-Z]{2}[0-9A-Z]{1,3})\)')
_LABEL = re.compile(r'(?im)^[\s*•\-–#>|]*(?:standort|standorte|einsatzort|arbeitsort|dienstort|arbeitsplatz|unser standort|location|work location|job location|'
                    r'place of work|workplace|lieu de travail|sede|ubicación|ubicacion)\s*[:\-–]\s*\**\s*(.{2,90})$')
_PC = {'DE': re.compile(r'(?<![\d\-/.,])(?:D-?\s?)?(\d{5})\s+([A-ZÄÖÜ][\wäöüß.\-]+(?:[ \-](?:am|an der|an|bei|im|in|ob der|vor der|v\. d\. H\.|i\.\s?\w+\.?|[A-ZÄÖÜ][\wäöüß.\-]+))*)'),
       'AT': re.compile(r'(?<![\d\-/.,])(?:A-?\s?)?(\d{4})\s+([A-ZÄÖÜ][\wäöüß.\-]+(?:[ \-](?:am|an der|an|bei|im|in|ob der|[A-ZÄÖÜ][\wäöüß.\-]+))*)'),
       'CH': re.compile(r'(?<![\d\-/.,])(?:CH-?\s?)?(\d{4})\s+([A-ZÄÖÜ][\wäöüß.\-]+(?:[ \-](?:am|an der|an|bei|im|in|[A-ZÄÖÜ][\wäöüß.\-]+))*)')}
# a postcode right after these words is the employer's (or the agency's) address, not the workplace
_CONTACT = re.compile(r'(?i)kontakt|ansprechpart|impressum|anschrift|postanschrift|sitz der gesellschaft|registergericht|handelsregister|amtsgericht|'
                      r'geschäftsführ|geschaeftsfuehr|datenschutz|bewerbung (?:per post|bitte an|an)|ihre bewerbung an|senden sie|schicken sie|e-mail|telefon|tel\.|fax|'
                      r'contact|privacy|headquarter|hauptsitz|firmensitz|registered office')
_AGENCY = re.compile(r'(?i)f(?:ü|ue)r (?:einen |unseren |unsere |einen namhaften |ein )?(?:\w+ )?(?:kunden|mandant\w*|auftraggeber)|im auftrag (?:unseres|unserer|eines|einer)|'
                     r'unser(?:e|em|en|er)? (?:kunde\w*|kundin|mandant\w*)|direktvermittlung|arbeitnehmer(?:ü|ue)berlassung|personalvermittlung|personaldienstleist|'
                     r'on behalf of (?:our|a) client|our client|for a client|for our client|recruitment agency|staffing agency|nous recrutons pour')
_AGENCY2 = re.compile(r'(?i)bei unseren (?:namhaften )?kunden|beim kunden vor ort|(?:ihren|unseren|bei) namhaften kunden|at our client|at client sites?|'
                      r'engineering-?dienstleist|ingenieurdienstleist')
_TITLE = re.compile(r'(?:\bin|\bim Raum|\bRaum|\bStandort|\bat|[|–\-@])\s+([A-ZÄÖÜ][\wäöüß.\-]+(?:[ \-](?:am|an der|bei|im|ob der|[A-ZÄÖÜ][\wäöüß.\-]+))?)\s*(?:\(|$|,|\||–|-)')
_TITLE_STOP = {'enterprise', 'global', 'remote', 'hybrid', 'field', 'home', 'office', 'sales', 'operations', 'energy', 'defense', 'defence', 'security', 'health',
               'industry', 'mobile', 'design', 'data', 'cloud', 'software', 'hardware', 'space', 'aerospace', 'automotive', 'product', 'engineering', 'management',
               'senior', 'junior', 'lead', 'manager', 'support', 'service', 'services', 'quality', 'test', 'production', 'europe', 'emea', 'apac', 'americas'}
# an inline workplace label anywhere in the text ("... - Arbeitsort: Linz - ...", "am Standort Lam")
_LABEL_INLINE = re.compile(r'(?i)\b(?:arbeitsort|einsatzort|dienstort|work location|job location|place of work)\s*:\s*([A-ZÄÖÜ][^\n,;|()/]{1,50})|'
                           r'\bam Standort\s+([A-ZÄÖÜ][\wäöüß\-]+(?:\s(?:am|an der|bei|im)\s[A-ZÄÖÜ][\wäöüß\-]+)?)')
_QUALIFIERS = {'am', 'an', 'a.', 'a', 'bei', 'b.', 'im', 'i.', 'in', 'ob', 'vor', 'v.', 'auf', 'unter', 'u.', 'ad', 'an der', 'sur', 'upon', 'on'}
_GENERIC_AFTER = {'Bereich', 'Rahmen', 'Team', 'Auftrag', 'Werk', 'Raum', 'Großraum'}
_LABEL_SKIP = re.compile(r'(?i)remote|hybrid|\bor\b|\boder\b|home ?office|various|multiple|mehrere|bundesweit|deutschlandweit|europaweit|weltweit|flexib|&|\+')
# the location field says the job is not at one place
_FIELD_REMOTE = re.compile(r'(?i)remote|home ?office|telearbeit|teleworker|anywhere|field[ -]based|work from home|wfh')
_FIELD_MULTI = re.compile(r'(?i)\bglobal\b|worldwide|weltweit|multiple|various|mehrere|bundesweit|deutschlandweit|europaweit|\d+\s+locations?|\beurope\b|\bemea\b|'
                          r'\bapac\b|\bamericas\b|nationwide|european union')
_FIELD_EMPTY = {'unspecified', 'none', 'n a', 'na', 'tbd', 'various', ''}


class Placer:
    """Places the postings that role-sites.json leaves without a point. One instance per build.

    index: [(id, title, company, url, company id)]; desc: {id: {'l': location text, 'x': text excerpt}}; jd_dir: the crawl's saved descriptions
    (jd/<sha1(url)[:10]>.md; optional); companies: {company id: {'kind': 'employer' | 'staffing' | 'aggregator', 'hq': {lat, lon, cc, src},
    'sites': [{lat, lon, cc, src}]}} (optional); counties: places.CountyIndex (n3 of a point)."""

    def __init__(self, index, desc, jd_dir=None, companies=None, counties=None, nuts=None, postcodes=None, log=None, every=5000):
        self.log, self.every, self.t0 = log, every, None
        self.info = {r[0]: r for r in index}
        self.desc = desc or {}
        self.jd_dir = jd_dir if jd_dir and os.path.isdir(jd_dir) else None
        self.companies = companies or {}
        self.counties = counties
        self.nuts = nuts or Nuts()
        self.pc = postcodes or Postcodes()
        self._cities = None
        self.coords = geo.coords()
        self.stats = Counter()
        self.conflict = set()       # postings whose text or title names a place in another country than the field: no employer fallback
        self._cur_field = ''
        self._cur_jid = None
        self.first_word = []            # postings whose label was placed by its first word only (audit)
        self.label_unresolved = set()   # postings whose text names a workplace no rule could place: no employer fallback
        self.nuts_codes = {}        # posting -> the NUTS codes of its location field (an employer fallback must lie inside one of them)

    # ---- the location field's own signals
    def field_of(self, jid):
        return (self.desc.get(jid) or {}).get('l', '') or ''

    def field_blocks_fallback(self, loc):
        """None if the field allows an employer fallback, else the reason: remote / multi (several places, several countries, 'global') /
        unresolved (it names a place below the country that no rule could place: guessing the employer's site would overrule it)."""
        if _FIELD_REMOTE.search(loc):
            return 'remote'
        if _FIELD_MULTI.search(loc):
            return 'multi'
        ccs = {p['country'] for p in geo.resolve(loc)['places'] if p.get('country')}
        if len(ccs) > 1:
            return 'multi'
        rest = NUTS_IN_TEXT.sub(' ', loc)
        for seg in _SEG.split(rest):
            k = geo._norm(seg)
            if k in _FIELD_EMPTY or len(k) < 3 or k in geo._COUNTRY_ALIAS or k in geo._STATE_ALIAS or re.fullmatch(r'[\d\s]+', k):
                continue
            pl = [p for p in geo.resolve(seg)['places'] if p.get('country')]
            if pl and not any(p.get('city') for p in pl):
                continue                                           # a country or a state in other words ('Rheinland, Deutschland' is not)
            return 'unresolved'
        return None

    def field_cc(self, jid):
        """the one country the location field names: the gazetteer's, else a bare ISO code segment ('Paranal, CL'), else a GeoNames town's"""
        loc = self.field_of(jid)
        ccs = {p['country'] for p in geo.resolve(loc)['places'] if p.get('country')}
        if not ccs:
            ccs = {s.strip() for s in _SEG.split(NUTS_IN_TEXT.sub(' ', loc)) if re.fullmatch(r'[A-Z]{2}', s.strip()) and s.strip() in geo.COUNTRY}
        if not ccs:
            g = self.gn_city(loc)
            ccs = {g[0]} if g else set()
        return ccs.pop() if len(ccs) == 1 else ''

    RULES = tuple(BASIS_PB)

    @staticmethod
    def pb_of_resolver(b):
        return pb_of_resolver(b)

    def us_state(self, jid):
        o = self.field_place((self.desc.get(jid) or {}).get('l', '')) or {}
        if o.get('cc') == 'US' and o.get('s1'):
            return o['s1']
        pl = [p for p in geo.resolve((self.desc.get(jid) or {}).get('l', ''))['places'] if p.get('country') == 'US' and p.get('state')]
        return self.s1_of_state('US', pl[0]['state']) if pl and len({p['state'] for p in pl}) == 1 else None

    # ---- helpers
    def s1_of_n3(self, n3):
        return self.nuts.s1(n3) if n3 and '-' not in n3 else None

    def s1_of_state(self, cc, state):
        if not state:
            return None
        if cc == 'DE':
            return _DE_STATE_NUTS1.get(state)
        if cc == 'US' and state in _US_STATE:
            return 'US-' + _US_STATE[state]
        return None

    def point_n3(self, lon, lat):
        return self.counties.code(lon, lat) if self.counties is not None and len(self.counties) else None

    def _city_point(self, cc, city):
        ll = self.coords.get(f'{cc}|{city}')
        return (float(ll[0]), float(ll[1])) if ll else None

    def text_of(self, jid):
        r = self.info.get(jid)
        t = ''
        if r is not None and self.jd_dir:
            p = os.path.join(self.jd_dir, hashlib.sha1(r[3].encode('utf-8')).hexdigest()[:10] + '.md')
            try:
                with open(p, encoding='utf-8', errors='replace') as fh:
                    t = fh.read(60000)
            except OSError:
                t = ''
        return t or (self.desc.get(jid) or {}).get('x', '') or ''

    def mk(self, b, p, cc, lat=None, lon=None, n3=None, s1=None, **kw):
        if lat is not None and n3 is None and p != 'county':
            n3 = self.point_n3(lon, lat)
        if s1 is None:
            s1 = self.s1_of_n3(n3)
        o = {'b': b, 'pb': BASIS_PB[b], 'p': p, 'cc': cc, 'lat': lat, 'lon': lon, 'n3': n3, 's1': s1}
        o.update(kw)
        return o

    # ---- 1. NUTS codes of the location field
    def nuts_codes_of(self, loc):
        codes = []
        for seg in (loc or '').split('|'):
            for code in NUTS_IN_TEXT.findall(seg):
                if self.nuts.get(code) is None:
                    continue
                named = [x['country'] for x in geo.resolve(NUTS_IN_TEXT.sub(' ', seg))['places'] if x.get('country')]
                if named and named[0] != self.nuts.cc(code):
                    continue                                    # "Casablanca (DES)": the country named and the code disagree
                codes.append(code)
        return codes

    def nuts_place(self, loc):
        codes = self.nuts_codes_of(loc)
        if not codes:
            return None
        ccs = {self.nuts.cc(c) for c in codes}
        if len(ccs) != 1:
            return None
        cc = ccs.pop()
        uniq = sorted(set(codes))
        if len(uniq) == 1 and self.nuts.get(uniq[0])[0] == 3:
            lv, name, lat, lon = self.nuts.get(uniq[0])
            return self.mk('nuts3', 'county', cc, lat, lon, n3=uniq[0], s1=self.nuts.s1(uniq[0]), name=name)
        states = {self.nuts.s1(c) for c in uniq}
        if len(states) == 1 and None not in states:
            return self.mk('nuts_state', 'region', cc, s1=states.pop())
        return {'b': None, 'cc': cc}                               # several states: the country only

    @property
    def cities(self):
        if self._cities is None:
            self._cities = Cities()
        return self._cities

    def gn_city(self, text, cc=''):
        """(cc, lat, lon) of the one town a text names, from GeoNames; segments that are a country or a state are skipped; several towns
        apart (more than SITE_KM) -> None"""
        hits = []
        for seg in _SEG.split(re.sub(r'\(.*?\)', ' ', text or ''))[:6]:
            k = geo._norm(seg)
            if len(k) < 3 or k in geo._COUNTRY_ALIAS or k in geo._STATE_ALIAS or re.search(r'\d', k) or k in ('remote', 'hybrid', 'unspecified'):
                continue
            h = self.cities.one(seg, cc)
            if h:
                hits.append(h)
        if not hits or len({h[0] for h in hits}) != 1 or any(km(hits[0][1], hits[0][2], h[1], h[2]) > SITE_KM for h in hits[1:]):
            return None
        return hits[0]

    # ---- 2. the location field
    def field_place(self, loc):
        places = [p for p in geo.resolve(loc or '')['places'] if p.get('country')]
        ccs = {p['country'] for p in places}
        if len(ccs) <= 1 and not _FIELD_REMOTE.search(loc or ''):
            pcs = self._pcs(loc or '', places[0]['country'] if places else '', contact_ok=True)   # "Hicklstr. 4, 85764 Oberschleißheim"
            if pcs and all(km(pcs[0][1], pcs[0][2], c[1], c[2]) <= SITE_KM for c in pcs[1:]):
                return self.mk('text_postcode', 'city', pcs[0][0], pcs[0][1], pcs[0][2])
        if not places:
            g = self.gn_city(loc)
            return self.mk('text_city_gn', 'city', g[0], g[1], g[2]) if g else None
        if len(ccs) != 1:
            return {'b': None, 'cc': ''}
        cc = places[0]['country']
        cities = {(p.get('city') or '') for p in places}
        if len(cities) == 1 and '' not in cities:
            city = places[0]['city']
            ll = self._city_point(cc, city)
            if ll:
                return self.mk('text_city', 'city', cc, ll[0], ll[1], s1=self.s1_of_state(cc, places[0].get('state')) if cc == 'US' else None, city=city)
            g = self.cities.one(city, cc)
            if g:
                return self.mk('text_city_gn', 'city', cc, g[1], g[2], s1=self.s1_of_state(cc, places[0].get('state')) if cc == 'US' else None, city=city)
        if '' in cities and len(cities) == 1:
            g = self.gn_city(loc, cc)                         # the board's gazetteer saw only the country: a town it does not know?
            if g:
                return self.mk('text_city_gn', 'city', cc, g[1], g[2])
        states = {self.s1_of_state(cc, p.get('state')) for p in places}
        if len(states) == 1 and None not in states:
            return self.mk('text_state', 'region', cc, s1=states.pop())
        return {'b': None, 'cc': cc}

    # ---- 3. the posting's text
    def _label_place(self, val, cc):
        """(cc, lat, lon) of a workplace label's value, or None (a value with options or 'remote' is never one place)"""
        val = re.sub(r'[*_`]', '', val).strip()
        if not val or _LABEL_SKIP.search(val) or geo._norm(val) == geo._norm(self._cur_field):
            return None
        got = self._pc_in(val, cc, contact_ok=True)
        if got:
            return got
        # "Lam im Bereich Mechanik" -> "Lam"; never "Halle Westfalen" -> "Halle" nor "Biberach a. d. Riss" -> "Biberach" (a place qualifier
        # after the first word means the full name is the place: no guess at its first word)
        toks = val.split()
        qualifier = len(toks) >= 2 and toks[1].lower() in _QUALIFIERS and not (len(toks) >= 3 and toks[2] in _GENERIC_AFTER)
        tries = (val, toks[0]) if len(toks) >= 2 and toks[1][:1].islower() and not qualifier else (val,)
        for v in tries:
            if v is not val:
                self.stats['label_first_word_try'] += 1
                self.first_word.append(self._cur_jid)
            pl = [p for p in geo.resolve(v)['places'] if p.get('country') and p.get('city')]
            if pl and len({p['city'] for p in pl}) == 1:
                ll = self._city_point(pl[0]['country'], pl[0]['city'])
                if ll:
                    return pl[0]['country'], ll[0], ll[1]
            if not pl:
                g = self.gn_city(v, cc)
                if g:
                    return g
        if not any(p.get('country') and not p.get('city') for p in geo.resolve(val)['places']):
            self.label_unresolved.add(self._cur_jid)            # a workplace the text names that no rule finds: never guess the employer's
        return None

    def desc_place(self, jid, cc, s1, allow_postcode=True):
        """A city point from the posting's own text, in the posting's country (and state, when known). A place the text names in another
        country marks the posting as a conflict (no employer fallback)."""
        r = self.info.get(jid)
        title = r[1] if r else ''
        text = self.text_of(jid)[:20000]
        self._cur_field = self.field_of(jid)
        self._cur_jid = jid
        cands = []
        for m in list(_LABEL.finditer(text)) + list(_LABEL_INLINE.finditer(text)):
            got = self._label_place(m.group(1) or (m.group(2) if m.re is _LABEL_INLINE else '') or '', cc)
            if got:
                cands.append(('desc_label',) + got)
                break
        if not cands:
            for m in _TITLE.finditer(title or ''):
                if geo._norm(m.group(1)).split(' ')[0] in _TITLE_STOP:
                    continue
                pl = [p for p in geo.resolve(m.group(1))['places'] if p.get('country') and p.get('city')]
                if pl:
                    ll = self._city_point(pl[0]['country'], pl[0]['city'])
                    if ll:
                        cands.append(('title_city', pl[0]['country'], ll[0], ll[1]))
                        break
        if not cands and allow_postcode:
            pcs = self._pcs(text, cc)
            if pcs:
                # several different places: only if they are one site (within SITE_KM of the first), else nothing
                c0 = pcs[0]
                if all(km(c0[1], c0[2], c[1], c[2]) <= SITE_KM for c in pcs[1:]):
                    cands.append(('desc_postcode',) + c0)
        for b, ccx, lat, lon in cands:
            if cc and ccx != cc:
                self.conflict.add(jid)
                self.stats['desc_other_country'] += 1
                continue
            o = self.mk(b, 'city', ccx, lat, lon)
            if s1 and o['s1'] and o['s1'] != s1:
                self.stats['desc_other_state'] += 1
                continue
            return o
        return None

    def _pc_in(self, s, cc, contact_ok=False):
        r = self._pcs(s, cc, contact_ok)
        return r[0] if r else None

    def _pcs(self, text, cc, contact_ok=False):
        out = []
        for c in ([cc] if cc in _PC else (['DE', 'AT', 'CH'] if not cc else [])):
            for m in _PC[c].finditer(text):
                if not contact_ok and _CONTACT.search(text[max(0, m.start() - 250):m.start()]):
                    continue
                ll = self.pc.match(c, m.group(1), m.group(2))
                if ll:
                    out.append((c, ll[0], ll[1]))
        return out

    # ---- 1-3 together: the posting's own evidence
    def own_place(self, jid, cc_hint):
        self.stats['own_calls'] += 1
        if self.log is not None and self.stats['own_calls'] % self.every == 0:
            import time
            self.t0 = self.t0 or time.time()
            self.log(f'places: placer {self.stats["own_calls"]} postings without a resolver point looked at ({time.time() - self.t0:.0f} s since the first progress line)')
        loc = self.field_of(jid)
        codes = self.nuts_codes_of(loc)
        if codes:
            self.nuts_codes[jid] = codes
        best = self.nuts_place(loc)
        if best is None:
            best = self.field_place(loc)
        best = best or {'b': None, 'cc': cc_hint or ''}
        cc = best.get('cc') or cc_hint or ''
        if best.get('b') in (None, 'nuts_state', 'text_state', 'nuts3'):
            # a postcode anywhere in the text only when the field names nothing we could not place, and the posting is not a recruiter's
            block = self.field_blocks_fallback(loc)
            allow_pc = block not in ('unresolved',) and not self.agency_text(jid)
            d = self.desc_place(jid, cc, best.get('s1'), allow_postcode=allow_pc)
            if d is not None and codes and not any((d.get('n3') or '').startswith(c) for c in codes):
                d = None                                           # outside every NUTS region the field names
            if d is not None and (best.get('b') != 'nuts3' or d.get('n3') == best.get('n3')):
                return d                                           # a town inside the named district (or state) refines it
        return best if best.get('b') else ({'b': None, 'cc': cc} if cc else None)

    # ---- 4. the employer's places
    def employer_kind(self, co):
        if not co:
            return 'none'
        return (self.companies.get(co) or {}).get('kind') or 'employer'

    def agency_text(self, jid):
        """The posting says it is placed for a client, or that the work is at clients' sites (recruiters, engineering service providers):
        the employer's own places are not the job's."""
        t = self.text_of(jid)[:20000] + ' ' + ((self.info.get(jid) or ('', ''))[1] or '')
        return bool(_AGENCY.search(t) or _AGENCY2.search(t))

    def company_place(self, co, cc, s1, n3, learned, jid=None):
        """learned: {(company id, cc): [(lat, lon, n3), ...]} of its exactly placed roles. Returns a placement or None.
        Never for agencies, a recruiter's or service provider's posting, a remote / multi-place / multi-country field, a field naming a place
        no rule could find (unless it is the HQ's own town), or a posting whose text names a place in another country; with NUTS codes in
        the field, only a point inside one of them."""
        if self.employer_kind(co) != 'employer' or not cc:
            return None
        if jid is not None:
            if jid in self.conflict or jid in self.label_unresolved:
                self.stats['fallback_blocked:conflict'] += 1
                return None
            if self.agency_text(jid):
                self.stats['fallback_blocked:agency_text'] += 1
                return None
        loc = self.field_of(jid) if jid is not None else ''
        block = self.field_blocks_fallback(loc) if jid is not None else None
        codes = self.nuts_codes.get(jid) or []
        ent = self.companies.get(co) or {}
        hq = ent.get('hq') or {}
        if block == 'unresolved' and not n3:
            # the field names a town no rule knows: only the HQ, and only when the HQ's own town is the one named
            rest = [geo._norm(s) for s in _SEG.split(NUTS_IN_TEXT.sub(' ', loc)) if len(geo._norm(s)) >= 3]
            hqt = geo._norm(hq.get('text') or '')
            if hq.get('cc') == cc and hq.get('lat') is not None and hqt and any(k and (k in hqt or hqt.split(' ')[-1] in k) for k in rest
                                                                                  if k not in geo._COUNTRY_ALIAS and k not in geo._STATE_ALIAS):
                return self.mk('company_hq', 'city', cc, hq['lat'], hq['lon'], hq_src=hq.get('src'))
            self.stats['fallback_blocked:unresolved'] += 1
            return None
        if block in ('remote', 'multi') and not n3:
            self.stats['fallback_blocked:' + block] += 1
            return None
        pts = learned.get((co, cc)) or []
        clusters = _clusters([(la, lo) for la, lo, _ in pts])
        known = [s for s in (ent.get('sites') or []) if s.get('cc') == cc and s.get('lat') is not None]
        if n3:                                                     # a NUTS3 district: the employer's single known site in it
            inside = [s for s in known if self.point_n3(s['lon'], s['lat']) == n3]
            inside += [{'lat': c[0], 'lon': c[1]} for c in clusters if self.point_n3(c[1], c[0]) == n3]
            inside = _clusters([(s['lat'], s['lon']) for s in inside])
            if len(inside) == 1:
                return self.mk('nuts3_company_site', 'site', cc, inside[0][0], inside[0][1], n3=n3)
            return None
        cand = None
        if len(pts) >= MAIN_MIN and clusters and clusters[0][2] >= MAIN_SHARE * len(pts):
            cand = self.mk('company_main_site', 'city', cc, clusters[0][0], clusters[0][1], share=round(clusters[0][2] / len(pts), 2))
        elif hq and hq.get('cc') == cc and hq.get('lat') is not None:
            others = [c for c in clusters if km(c[0], c[1], hq['lat'], hq['lon']) > SITE_KM]
            others_known = [s for s in known if km(s['lat'], s['lon'], hq['lat'], hq['lon']) > SITE_KM]
            if not others and not others_known:              # no several comparable sites in the country
                cand = self.mk('company_hq', 'city', cc, hq['lat'], hq['lon'], hq_src=hq.get('src'))
        if cand is None:
            return None
        if s1 and cand['s1'] and cand['s1'] != s1:
            return None
        if codes and not any((cand.get('n3') or '').startswith(c) for c in codes):
            self.stats['fallback_blocked:outside_nuts'] += 1
            return None
        return cand


def _clusters(points):
    """[(lat, lon, n)] of points merged within SITE_KM of each cluster's first point, largest first."""
    cl = []
    for la, lo in points:
        for c in cl:
            if km(c[0], c[1], la, lo) <= SITE_KM:
                c[2] += 1
                break
        else:
            cl.append([la, lo, 1])
    cl.sort(key=lambda c: -c[2])
    return [tuple(c) for c in cl]
