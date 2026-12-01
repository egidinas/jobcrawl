"""Regression test for jobcrawl/geo/geo.py (ported from the reference board's tools/test_geo.py): python -m unittest tests.test_geo

The golden strings are real location texts from the feed plus the usual traps (state codes that are also countries, cities that exist in
several countries, text that merely contains a place name). If a change moves any of them, the diff shows which."""
import sys
import unittest

from jobcrawl.geo import geo

# raw text -> list of (city, state, country); '' where not known
GOLDEN = {
    'München, DE': [('Munich', 'Bavaria', 'DE')],
    'MÜNCHEN, Bavaria, Germany': [('Munich', 'Bavaria', 'DE')],
    'Munich / Bavaria / Germany': [('Munich', 'Bavaria', 'DE')],
    'Munich (Unterföhring), DE': [('Munich', 'Bavaria', 'DE')],
    'Garching b. München (DE)': [('Garching', 'Bavaria', 'DE')],
    'Gräfelfing / Munich / Germany': [('Gräfelfing', 'Bavaria', 'DE')],
    'München, BY, DEU, 80809': [('Munich', 'Bavaria', 'DE')],
    '28359, Bremen': [('Bremen', 'Bremen', 'DE')],
    'Munich | Amsterdam, NL': [('Munich', 'Bavaria', 'DE'), ('Amsterdam', '', 'NL')],
    'Rockville, MD or Hawthorne, CA': [('Rockville', 'Maryland', 'US'), ('Hawthorne', 'California', 'US')],
    'Dublin, CA': [('Dublin', 'California', 'US')],
    'Dublin, Ireland': [('Dublin', '', 'IE')],
    'Lemont, IL USA': [('Lemont', 'Illinois', 'US')],
    'Santa Rosa, CA USA': [('Santa Rosa', 'California', 'US')],
    'USA Saint Louis MO (Customer Site)': [('Saint Louis', 'Missouri', 'US')],
    'US-NY-Farmingdale (Sensors)': [('Farmingdale', 'New York', 'US')],
    'Springfield, IL': [('Springfield', 'Illinois', 'US')],
    'Hsinchu': [('Hsinchu', '', 'TW')],
    'Taichung': [('Taichung', '', 'TW')],
    'Singapore': [('', '', 'SG')],   # a city-state: country level
    'Toulouse, France': [('Toulouse', '', 'FR')],
}
LEVEL = {'Europe': 'continent', 'Germany': 'country', 'Unspecified': 'none', 'Remote': 'none'}


def check():
    """Returns the list of failures (empty when every golden case holds)."""
    bad = []
    for text, want in GOLDEN.items():
        got = [(p['city'], p['state'], p['country']) for p in geo.resolve(text)['places']]
        if got != want:
            bad.append(f'{text!r}: want {want}, got {got}')
    for text, lv in LEVEL.items():
        got = geo.resolve(text if text != 'Unspecified' else '')['level']
        if got != lv:
            bad.append(f'{text!r}: want level {lv}, got {got}')
    # the 58 Munich spellings of the feed collapse to one city
    spellings = ['München', 'Munich', 'MUNICH', 'München, Deutschland', 'Munich, Germany', 'Munich, DE', 'Muenchen', 'München, Bayern', 'Munich, Bavaria']
    for t in spellings:
        p = geo.resolve(t)['primary']
        if not p or (p['city'], p['country']) != ('Munich', 'DE'):
            bad.append(f'Munich spelling {t!r} -> {p}')
    return bad


class GeoGoldenTest(unittest.TestCase):
    def test_golden_cases(self):
        bad = check()
        self.assertEqual(bad, [], '\n'.join(bad))


if __name__ == '__main__':
    sys.exit(unittest.main())


# 1 Dec 2026 (Micron, Workday): site codes are no places, a dash part after "<place>, <country>" naming a place abroad is a site, and the
# region: any Bavarian place -> Munich & Bavaria, else any German place -> Germany (Other), else the first-named place
SITES = {
    'Fab 10N/X, Singapore': ([('', '', 'SG')], 'Singapore', 'Singapore'),
    'Fab 10A, Singapore': ([('', '', 'SG')], 'Singapore', 'Singapore'),
    'MSB, Singapore': ([('', '', 'SG')], 'Singapore', 'Singapore'),
    'Taichung - Fab 16, Taiwan': ([('Taichung', '', 'TW')], 'Taichung, Taiwan', 'Japan & Asia-Pacific'),
    'Taichung - MTB, Taiwan': ([('Taichung', '', 'TW')], 'Taichung, Taiwan', 'Japan & Asia-Pacific'),
    'Hiroshima - Fab 15, Japan': ([('Hiroshima', '', 'JP')], 'Hiroshima, Japan', 'Japan & Asia-Pacific'),
    'Penang, Malaysia - Grande': ([('Penang', '', 'MY')], 'Penang, Malaysia', 'Japan & Asia-Pacific'),
    'Manassas, VA -  Fab 6': ([('Manassas', 'Virginia', 'US')], 'Manassas, Virginia', 'United States'),
    # unchanged: two real places stay two places
    'Munich, Germany - Berlin': ([('Munich', 'Bavaria', 'DE'), ('Berlin', 'Berlin', 'DE')], 'Munich, Bavaria +1', 'Munich & Bavaria'),
    # any real place in Bavaria -> Munich & Bavaria; else any in Germany -> Germany (Other); else the first-named place (policy 1 Dec)
    'Penang, Malaysia; Munich, Germany': ([('Penang', '', 'MY'), ('Munich', 'Bavaria', 'DE')], 'Penang, Malaysia +1', 'Munich & Bavaria'),
    'Berlin, Germany; Penang, Malaysia': ([('Berlin', 'Berlin', 'DE'), ('Penang', '', 'MY')], 'Berlin +1', 'Germany (Other)'),
    'Köln, / München, / Berlin, / Hamburg, / Bonn': (None, None, 'Munich & Bavaria'),
    'Paris | London | Munich | Stockholm HQ': (None, None, 'Munich & Bavaria'),
    'Zürich | Berlin': (None, None, 'Germany (Other)'),
    'Paris | Tokyo': (None, None, 'Europe'),
    'Tokyo | Paris': (None, None, 'Japan & Asia-Pacific'),
    'USA - New York - Malta': (None, None, 'United States'),
    # parser misreads (1 Dec): a repeated name is the city's region and the typed country decides; an office word alone is no place;
    # Melaka is Malacca
    'Cordoba, Cordoba, Spain': ([('Cordoba', '', 'ES')], 'Cordoba, Spain', 'Europe'),
    'Munich, Munich, Germany': ([('Munich', 'Bavaria', 'DE')], 'Munich, Bavaria', 'Munich & Bavaria'),
    'Bank - London (UK), United Kingdom': ([('London', '', 'GB')], 'London, United Kingdom', 'Europe'),
    'Bank, India': ([('Bank', '', 'IN')], 'Bank, India', 'Japan & Asia-Pacific'),
    'Melaka · Guadalajara · Malacca, Malacca, MY · Guadalajara, Jalisco, MX': ([('Malacca', '', 'MY'), ('Guadalajara', '', 'MX')], 'Malacca, Malaysia +1', 'Japan & Asia-Pacific'),
}


class SiteCodesAndPrimaryRegionTest(unittest.TestCase):
    def test_sites_and_primary_region(self):
        for text, (places, label, region) in SITES.items():
            g = geo.resolve(text)
            if places is not None:
                self.assertEqual([(p['city'], p['state'], p['country']) for p in g['places']], places, text)
            if label is not None:
                self.assertEqual(geo.display(g), label, text)
            self.assertEqual(geo.region_of(g), region, text)

    def test_second_place_still_counts_in_the_scopes(self):
        g = geo.resolve('Paris | Tokyo')
        self.assertEqual(geo.region_of(g), 'Europe')
        # a site of a place is no place: "Grande" must not pull Penang into a German region or scope
        g = geo.resolve('Penang, Malaysia - Grande')
        self.assertEqual(geo.region_of(g), 'Japan & Asia-Pacific')
        self.assertNotIn('germany', geo.scopes_of(g))
