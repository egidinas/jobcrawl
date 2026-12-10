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
    def test_country_and_continent_need_compatible_context(self):
        for value, expected in (
            ('Europe | USA', [('', 'EU'), ('US', 'NA')]),
            ('USA | Europe', [('US', 'NA'), ('', 'EU')]),
            ('Europe | Germany', [('DE', 'EU')]),
        ):
            with self.subTest(value=value):
                self.assertEqual([(p['country'], p['continent']) for p in geo.resolve(value)['places']], expected)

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
    # the FIRST-named place decides (owner 2026-12-10, replacing the 1 Dec "any place in Bavaria" rule); the others are additional places
    'Penang, Malaysia; Munich, Germany': ([('Penang', '', 'MY'), ('Munich', 'Bavaria', 'DE')], 'Penang, Malaysia +1', 'Japan & Asia-Pacific'),
    'Berlin, Germany; Penang, Malaysia': ([('Berlin', 'Berlin', 'DE'), ('Penang', '', 'MY')], 'Berlin +1', 'Germany (Other)'),
    'Köln, / München, / Berlin, / Hamburg, / Bonn': (None, None, 'Germany (Other)'),
    'Paris | London | Munich | Stockholm HQ': (None, None, 'Europe'),
    'Munich | Paris | London': (None, None, 'Munich & Bavaria'),
    'Zürich | Berlin': (None, None, 'Europe'),
    'Berlin | Zürich': (None, None, 'Germany (Other)'),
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

    def test_second_place_counts_for_nothing(self):
        g = geo.resolve('Paris | Tokyo')
        self.assertEqual(geo.region_of(g), 'Europe')
        # a site of a place is no place: "Grande" must not pull Penang into a German region or scope
        g = geo.resolve('Penang, Malaysia - Grande')
        self.assertEqual(geo.region_of(g), 'Japan & Asia-Pacific')
        self.assertNotIn('germany', geo.scopes_of(g))


# 9 Dec 2026: a posting whose location field names no place used to take the employer's headquarters (275 Airbus roles from Getafe,
# Querétaro or Tianjin stood in Augsburg). Its own signals come first now: Workday "<Town> Area", the address (/job/<Location>/...),
# a SuccessFactors address that starts with the town, a NUTS code in a EURES field. A posting with none of them has no place.
class PostingOwnPlaceTest(unittest.TestCase):
    def places(self, g):
        return [(p['city'] or p['area'], p['state'], p['country']) for p in g['places']] if g else None

    def test_area_suffix_and_location_counts(self):
        # "<Town> Area" is the area around the town, not its centre: no city, area "<town> area", level 'area', no point
        self.assertEqual(self.places(geo.resolve('Getafe Area')), [('Getafe area', '', 'ES')])
        self.assertEqual(self.places(geo.resolve('Kuala Lumpur Area')), [('Kuala Lumpur area', '', 'MY')])
        self.assertEqual(self.places(geo.resolve('Saint Nazaire Area')), [('Saint-Nazaire area', '', 'FR')])
        g = geo.resolve('München Area')
        self.assertEqual(self.places(g), [('Munich area', 'Bavaria', 'DE')])
        self.assertEqual((g['level'], g['places'][0]['city'], geo.display(g)), ('area', '', 'Munich area, Bavaria'))
        self.assertEqual(geo.latlons(geo.compact(g)), [])   # an area has no point of its own
        self.assertEqual(geo.region_of(g), 'Munich & Bavaria')
        self.assertEqual(geo.display(geo.resolve('Hamburg Area')), 'Hamburg area')
        self.assertEqual(geo.area_label('a:Hamburg area'), ('Hamburg area', 'Großraum Hamburg'))
        self.assertEqual(self.places(geo.resolve('Toulouse')), [('Toulouse', '', 'FR')])   # a town stays a town
        self.assertEqual(geo.resolve('3 Locations')['places'], [])
        self.assertEqual(geo.resolve('Bay Area')['places'], [])   # the suffix rule needs a known place before it

    def test_district_of_a_town_is_no_place(self):
        # "Ulm / Weststadt": Weststadt is a district of Ulm, not the gazetteer's Weststadt elsewhere
        for text in ('Ulm / Weststadt', 'Ulm Weststadt', 'Ulm - Weststadt'):
            g = geo.resolve(text)
            self.assertEqual(self.places(g), [('Ulm', 'Baden-Württemberg', 'DE')], text)
            self.assertEqual(geo.display(g), 'Ulm, Baden-Württemberg', text)

    def test_workday_address(self):
        wd = 'https://ag.wd3.myworkdayjobs.com/Airbus/job/'
        self.assertEqual(geo.workday_slug(wd + 'Getafe-Area/Derivatives-Designer_JR10453442-1'), 'Getafe-Area')
        self.assertEqual(geo.workday_slug('https://ag.wd3.myworkdayjobs.com/en-US/Airbus/job/Hamburg-Area/x_JR1'), 'Hamburg-Area')
        self.assertEqual(geo.workday_slug(wd + 'AOG-Desk-Team-Leader_JR10125689'), '')   # no location segment
        self.assertEqual(geo.workday_slug('https://example.com/job/Getafe-Area/x'), '')
        cases = {'Getafe-Area/x_JR1': [('Getafe area', '', 'ES')], 'Mnchen-Area/x_JR1': [('Munich area', 'Bavaria', 'DE')],
                 'Donauwrth/x_JR1': [('Donauwörth', 'Bavaria', 'DE')], 'Taufkirchen--Ottobrunn/x_JR1': [('Taufkirchen', 'Bavaria', 'DE')],
                 'Manching/x_JR1': [('Manching', 'Bavaria', 'DE')], 'Kuala-Lumpur-Area/x_JR1': [('Kuala Lumpur area', '', 'MY')],
                 'Ulm--Weststadt/x_JR1': [('Ulm', 'Baden-Württemberg', 'DE')]}
        for seg, want in cases.items():
            g = geo.from_url(wd + seg)
            self.assertEqual(self.places(g), want, seg)
            self.assertEqual(geo.compact(g)['b'], 'url')
        self.assertIsNone(geo.from_url(wd + 'AOG-Desk-Team-Leader_JR10125689'))
        self.assertIsNone(geo.from_url(wd + 'Cazaux-AH---Mil-Site/x_JR1'))

    def test_board_spelling_of_an_address_segment(self):
        rows = [('https://ag.wd3.myworkdayjobs.com/Airbus/job/Santiago-De-Quertaro_Area/a_JR1', 'Santiago De Querétaro_Area'),
                ('https://ag.wd3.myworkdayjobs.com/Airbus/job/Santiago-De-Quertaro_Area/b_JR2', 'Santiago De Querétaro_Area'),
                ('https://ag.wd3.myworkdayjobs.com/Airbus/job/Getafe-Area/c_JR3', '2 Locations')]   # no place: teaches nothing
        known = geo.learn_url_places(rows)
        self.assertEqual(known, {'santiago-de-quertaro_area': 'Santiago De Querétaro_Area'})
        self.assertIsNone(geo.from_url('https://ag.wd3.myworkdayjobs.com/Airbus/job/Santiago-De-Quertaro_Area/d_JR4'))
        g = geo.from_url('https://ag.wd3.myworkdayjobs.com/Airbus/job/Santiago-De-Quertaro_Area/d_JR4', known)
        self.assertEqual([p['country'] for p in g['places']], ['MX'])
        self.assertEqual(geo.workday_key('Taufkirchen / Ottobrunn'), 'taufkirchen--ottobrunn')

    def test_successfactors_address(self):
        self.assertEqual(geo.rmk_location('https://job.rohde-schwarz.com/job/Memmingen-Qualifizierte-Fachkraft-%28mwd%29-87700/1'), 'Memmingen')
        self.assertEqual(geo.rmk_location('https://jobs.knds.de/job/M%C3%BCnchen-Integrated-Logistic-Support-80997'), 'München')
        self.assertEqual(geo.rmk_location('https://careers.edgegroup.ae/job/Abu-Dhabi-Range-Conducting-Officer-RCO/733707722/'), 'Abu Dhabi')
        self.assertEqual(geo.rmk_location('https://careers.nus.edu.sg/job/Administrative-Director/35056-en_GB/'), '')   # title first
        self.assertEqual(geo.rmk_location('https://x.example/job/Lead-Engineer/123/'), '')   # a title word that is also a town
        self.assertEqual(geo.rmk_location('https://ag.wd3.myworkdayjobs.com/Airbus/job/Getafe-Area/x_JR1'), '')

    def test_nuts_code_in_the_field(self):
        self.assertEqual(self.places(geo.nuts_place('Germany (DE600)')), [('Hamburg', 'Hamburg', 'DE')])
        self.assertEqual(self.places(geo.nuts_place('Germany (DE501)')), [('Bremen', 'Bremen', 'DE')])
        self.assertEqual(self.places(geo.nuts_place('Germany (DE111)')), [('Stuttgart', 'Baden-Württemberg', 'DE')])
        g = geo.nuts_place('Germany (DE734)')   # a rural district: the district (named after its town) as an area, with its state
        self.assertEqual(self.places(g), [('Kassel district', 'Hesse', 'DE')])
        self.assertEqual((g['level'], geo.display(g)), ('area', 'Kassel district, Hesse'))
        self.assertEqual(self.places(geo.nuts_place('Germany (DE2)')), [('', 'Bavaria', 'DE')])
        self.assertIsNone(geo.nuts_place('Germany'))
        self.assertEqual(geo.compact(geo.nuts_place('Germany (DE600)'))['b'], 'nuts')

    def test_no_place_means_no_geo(self):
        g = geo.resolve('Unspecified')
        self.assertEqual(g['places'], [])
        self.assertEqual(geo.compact(g), {})
        self.assertEqual(geo.latlons(geo.compact(g)), [])
