"""Placement below the country (jobcrawl.map.placement) and the rev 3 place file (places.build_places with a placer)."""
import unittest

from jobcrawl.map import places
from jobcrawl.map.placement import Placer, Nuts, pb_of_resolver

NUTS = Nuts()


class Counties:
    """stand-in for places.CountyIndex: Munich, Gilching and Berlin by box"""
    BOX = [('DE212', 11.3, 47.9, 11.8, 48.3), ('DE300', 13.0, 52.3, 13.8, 52.7), ('AT312', 13.8, 48.0, 14.6, 48.5)]

    def __len__(self):
        return 2

    def code(self, lon, lat):
        for c, x0, y0, x1, y1 in self.BOX:
            if x0 <= lon <= x1 and y0 <= lat <= y1:
                return c
        return None


def mk(rows, companies=None):
    """rows: [(id, title, company id, location, text)]"""
    index = [(r[0], r[1], r[2], f'https://example.org/{r[0]}', r[2]) for r in rows]
    desc = {r[0]: {'l': r[3], 'x': r[4]} for r in rows}
    return index, desc, Placer(index, desc, companies=companies or {}, counties=Counties(), nuts=NUTS)


class NutsTest(unittest.TestCase):
    def test_tables(self):
        self.assertEqual(NUTS.get('DE147')[0], 3)
        self.assertEqual(NUTS.s1('DE212'), 'DE2')
        self.assertIsNone(NUTS.s1('CH040'))           # one NUTS1 region in the country: no state
        self.assertEqual(NUTS.cc('EL303'), 'GR')

    def test_county(self):
        _, _, pl = mk([('a', 'Engineer', 'x', 'Germany (DE147)', '')])
        o = pl.own_place('a', 'DE')
        self.assertEqual((o['b'], o['p'], o['n3'], o['s1'], o['pb']), ('nuts3', 'county', 'DE147', 'DE1', 'exact'))
        self.assertIsNotNone(o['lat'])

    def test_state_and_several(self):
        _, _, pl = mk([('a', 'E', 'x', 'Germany (DE2)', ''), ('b', 'E', 'x', 'Germany (DE212) | Germany (DE21H)', ''),
                       ('c', 'E', 'x', 'Germany (DE212) | Germany (DE300)', ''), ('d', 'E', 'x', 'Germany (DE212) | Germany (DE212)', '')])
        self.assertEqual((pl.own_place('a', 'DE')['b'], pl.own_place('a', 'DE')['s1']), ('nuts_state', 'DE2'))
        self.assertEqual((pl.own_place('b', 'DE')['b'], pl.own_place('b', 'DE')['s1']), ('nuts_state', 'DE2'))
        self.assertEqual(pl.own_place('c', 'DE')['b'], None)                     # two states: the country only
        self.assertEqual(pl.own_place('d', 'DE')['n3'], 'DE212')

    def test_false_codes(self):
        _, _, pl = mk([('a', 'E', 'x', 'Munich (DEU)', ''), ('b', 'E', 'x', 'Casablanca (DES)', ''), ('c', 'E', 'x', 'Austria (DE147)', '')])
        self.assertNotEqual((pl.own_place('a', '') or {}).get('b'), 'nuts3')
        self.assertNotEqual((pl.own_place('b', '') or {}).get('b'), 'nuts3')
        self.assertNotEqual((pl.own_place('c', '') or {}).get('b'), 'nuts3')     # country named and code disagree


class TextTest(unittest.TestCase):
    def test_field_city_and_state(self):
        _, _, pl = mk([('a', 'E', 'x', 'Munich, Germany', ''), ('b', 'E', 'x', 'Bayern', ''), ('c', 'E', 'x', 'Germany', '')])
        self.assertEqual(pl.own_place('a', 'DE')['b'], 'text_city')
        o = pl.own_place('b', 'DE')
        self.assertEqual((o['b'], o['s1'], o['lat']), ('text_state', 'DE2', None))
        self.assertIsNone((pl.own_place('c', 'DE') or {}).get('b'))

    def test_geonames_fallback(self):
        _, _, pl = mk([('a', 'E', 'x', 'Büdelsdorf, DE', ''), ('b', 'E', 'x', 'Fellbach / Bamberg', ''), ('c', 'E', 'x', 'Unspecified', '')])
        o = pl.own_place('a', 'DE')
        self.assertEqual((o['b'], o['cc'], o['pb']), ('text_city_gn', 'DE', 'exact'))
        self.assertAlmostEqual(o['lat'], 54.32, delta=0.1)
        self.assertNotIn((pl.own_place('b', 'DE') or {}).get('b'), ('text_city', 'text_city_gn'))   # two towns apart: no point
        self.assertIsNone((pl.own_place('c', '') or {}).get('b'))

    def test_label_line(self):
        _, _, pl = mk([('a', 'Ingenieur (m/w/d)', 'x', 'Germany', 'Wir suchen.\nStandort: 82205 Gilching\nKontakt: Firma, 10115 Berlin')])
        o = pl.own_place('a', 'DE')
        self.assertEqual((o['b'], o['pb'], o['p']), ('desc_label', 'inferred', 'city'))
        self.assertAlmostEqual(o['lat'], 48.1, delta=0.2)

    def test_postcode_not_from_contact(self):
        _, _, pl = mk([('a', 'E', 'x', 'Unspecified', 'Ihre Bewerbung an: Personal GmbH, Hauptstr. 1, 10115 Berlin')])
        self.assertIsNone((pl.own_place('a', '') or {}).get('b'))
        _, _, pl = mk([('a', 'E', 'x', 'Unspecified', 'Arbeiten Sie bei uns in 82205 Gilching am Ammersee.')])
        self.assertEqual(pl.own_place('a', '')['b'], 'desc_postcode')

    def test_title(self):
        _, _, pl = mk([('a', 'Wohnbereichsleitung Job in Bielefeld | BS Benli', 'x', 'Unspecified', '')])
        o = pl.own_place('a', '')
        self.assertEqual((o['b'], o['cc']), ('title_city', 'DE'))

    def test_label_options_inline_and_title_stop(self):
        _, _, pl = mk([('a', 'E', 'x', 'Remote (Remote)', 'Location: SF, Berlin or Remote'),
                       ('b', 'E', 'x', 'Austria (AT312)', 'sucht für einen Kunden 1 Mechatroniker - Arbeitsort: Linz - Anstellung bei uns'),
                       ('c', 'Principal Procurement Manager -  Enterprise', 'x', 'United States', ''),
                       ('d', 'E', 'x', 'Hicklstr. 4, 85764 Oberschleißheim, DE', '')])
        self.assertNotEqual((pl.own_place('a', 'DE') or {}).get('b'), 'desc_label')
        o = pl.own_place('b', 'AT')
        self.assertEqual(o['b'], 'desc_label')
        self.assertAlmostEqual(o['lat'], 48.3, delta=0.1)
        self.assertIsNone((pl.own_place('c', 'US') or {}).get('lat'))
        self.assertEqual(pl.own_place('d', 'DE')['b'], 'text_postcode')

    def test_desc_must_agree_with_state(self):
        _, _, pl = mk([('a', 'E', 'x', 'Bayern', 'Standort: Berlin')])
        self.assertEqual(pl.own_place('a', 'DE')['b'], 'text_state')


class CompanyTest(unittest.TestCase):
    def setUp(self):
        self.co = {'acme': {'kind': 'employer', 'hq': {'lat': 48.137, 'lon': 11.575, 'cc': 'DE', 'src': 'wikidata'}, 'sites': []},
                   'multi': {'kind': 'employer', 'hq': {'lat': 48.137, 'lon': 11.575, 'cc': 'DE'}, 'sites': [{'lat': 52.52, 'lon': 13.40, 'cc': 'DE'}]},
                   'temp': {'kind': 'staffing', 'hq': {'lat': 48.137, 'lon': 11.575, 'cc': 'DE'}}}

    def test_hq_only_direct_same_country_single_site(self):
        _, _, pl = mk([], self.co)
        self.assertEqual(pl.company_place('acme', 'DE', None, None, {})['b'], 'company_hq')
        self.assertEqual(pl.company_place('acme', 'DE', None, None, {})['pb'], 'hq')
        self.assertIsNone(pl.company_place('acme', 'AT', None, None, {}))                    # HQ in another country
        self.assertIsNone(pl.company_place('multi', 'DE', None, None, {}))                   # several comparable sites
        self.assertIsNone(pl.company_place('temp', 'DE', None, None, {}))                    # agency
        self.assertIsNone(pl.company_place('', 'DE', None, None, {}))
        self.assertIsNone(pl.company_place('acme', 'DE', 'DE1', None, {}))                   # HQ in another state than the posting names

    def test_agency_text_blocks_fallback(self):
        _, _, pl = mk([('a', 'Projektleiter (m/w/d)', 'acme', 'Germany', 'Für unseren Kunden, ein Maschinenbauer, suchen wir'),
                       ('b', 'Projektleiter (m/w/d)', 'acme', 'Germany', 'Wir bauen Maschinen.')], self.co)
        self.assertIsNone(pl.company_place('acme', 'DE', None, None, {}, jid='a'))
        self.assertEqual(pl.company_place('acme', 'DE', None, None, {}, jid='b')['b'], 'company_hq')

    def test_fallback_guards_from_the_hand_check(self):
        co = dict(self.co, vat={'kind': 'employer', 'hq': {'lat': 47.36, 'lon': 9.53, 'cc': 'CH', 'text': 'Haag (Rheintal)'}})
        rows = [('remote', 'E', 'acme', 'United States - Remote', ''), ('multi', 'E', 'acme', 'Norway; UK', ''), ('glob', 'E', 'acme', 'Germany / Global', ''),
                ('unres', 'E', 'acme', 'Feldbach, CH', ''), ('us', 'Buyer - Coppell, TX', 'acme', 'Germany', ''), ('vat', 'E', 'vat', 'Haag, St. Gallen, CH', ''),
                ('svc', 'E', 'acme', 'Germany', 'ALTEN bietet ihren namhaften Kunden Engineering'), ('plain', 'E', 'acme', 'Germany', 'Wir bauen Maschinen.')]
        _, _, pl = mk(rows, co)
        for jid, cc in (('remote', 'DE'), ('multi', 'DE'), ('glob', 'DE'), ('unres', 'CH'), ('us', 'DE'), ('vat', 'CH'), ('svc', 'DE'), ('plain', 'DE')):
            pl.own_place(jid, cc)
        got = {jid: (pl.company_place(co_, cc, None, None, {}, jid=jid) or {}).get('b')
               for jid, co_, cc in (('remote', 'acme', 'DE'), ('multi', 'acme', 'DE'), ('glob', 'acme', 'DE'), ('unres', 'acme', 'CH'), ('us', 'acme', 'DE'),
                                    ('vat', 'vat', 'CH'), ('svc', 'acme', 'DE'), ('plain', 'acme', 'DE'))}
        self.assertEqual(got, {'remote': None, 'multi': None, 'glob': None, 'unres': None, 'us': None, 'vat': 'company_hq', 'svc': None, 'plain': 'company_hq'})

    def test_fallback_inside_named_nuts(self):
        _, _, pl = mk([('a', 'E', 'acme', 'Germany (DE94G) | Germany (DE600)', ''), ('b', 'E', 'acme', 'Germany (DE212) | Germany (DE21H)', '')], self.co)
        pl.own_place('a', 'DE')
        pl.own_place('b', 'DE')
        self.assertIsNone(pl.company_place('acme', 'DE', None, None, {}, jid='a'))         # HQ in Munich, outside Lower Saxony / Hamburg
        self.assertEqual(pl.company_place('acme', 'DE', 'DE2', None, {}, jid='b')['b'], 'company_hq')

    def test_main_site(self):
        _, _, pl = mk([], {})
        learned = {('z', 'DE'): [(52.52, 13.40, None)] * 8 + [(48.137, 11.575, None)]}
        o = pl.company_place('z', 'DE', None, None, learned)
        self.assertEqual((o['b'], o['pb']), ('company_main_site', 'inferred'))
        learned = {('z', 'DE'): [(52.52, 13.40, None)] * 3 + [(48.137, 11.575, None)] * 2}
        self.assertIsNone(pl.company_place('z', 'DE', None, None, learned))


class FileTest(unittest.TestCase):
    def test_rev3_columns_and_counts(self):
        index, desc, pl = mk([('a', 'E', 'acme', 'Germany (DE212)', ''), ('b', 'E', 'acme', 'Bayern', ''), ('c', 'E', 'acme', 'Germany', ''),
                              ('d', 'E', '', 'Germany', '')],
                             {'acme': {'kind': 'employer', 'hq': {'lat': 48.137, 'lon': 11.575, 'cc': 'DE'}}})
        roles = {'c': {'p': 'country', 'b': 'posting_place'}}
        doc = places.build_places(roles, [(r[0], r[4], 'DE', None) for r in index], 'test', placer=pl)
        self.assertEqual(doc['cols'][:8], ['id', 'co', 'cc', 'p', 'b', 'lon', 'lat', 'n3'])
        self.assertEqual(doc['cols'][8:], ['pb', 's1'])
        self.assertEqual(doc['rev'], 3)
        rows = {r[0]: r for r in doc['rows']}
        self.assertEqual((doc['precisions'][rows['a'][3]], rows['a'][7], rows['a'][8], rows['a'][9]), ('county', 'DE212', 'exact', 'DE2'))
        # b: state only from the text, then the HQ (in Bavaria) places it
        self.assertEqual((doc['bases'][rows['b'][4]], rows['b'][8]), ('company_hq', 'hq'))
        self.assertEqual(doc['bases'][rows['c'][4]], 'company_hq')
        self.assertEqual((rows['d'][5], rows['d'][8], rows['d'][9]), (None, None, None))       # no company: country only
        self.assertEqual(doc['counts']['located'], 3)

    def test_rev2_unchanged_without_placer(self):
        doc = places.build_places({}, [('a', 'x', 'DE', None)], 'test')
        self.assertEqual((doc['rev'], len(doc['cols'])), (2, 8))

    def test_resolver_pb(self):
        self.assertEqual(pb_of_resolver('rule:geo_resolver (city)'), 'exact')
        self.assertEqual(pb_of_resolver('rule:geo_resolver (nuts3_city:city_near)'), 'inferred')
        self.assertEqual(pb_of_resolver('rule:company_site_25km'), 'inferred')


if __name__ == '__main__':
    unittest.main()
