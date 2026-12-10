"""The place ladder (jobcrawl/geo/ladder.py): rung by rung, the first-place rule, raw unknown names, the inferred threshold."""
import unittest

from jobcrawl.geo import geo, ladder

INDEX = ladder.TextIndex()


def role(**kw):
    base = dict(url='https://example.com/job/1', company='Acme', title='Engineer', location='', description='')
    base.update(kw)
    return base


def city(res):
    p = res['geo'] and res['geo']['places'] and res['geo']['places'][0]
    return (p['city'], p['country']) if p else None


class FirstPlaceTest(unittest.TestCase):
    def test_several_places_count_for_the_first_named(self):
        r = ladder.place_role(role(location='Munich | Berlin'), INDEX)
        self.assertEqual(city(r), ('Munich', 'DE'))
        self.assertEqual([p['city'] for p in r['additional_places']], ['Berlin'])
        c = ladder.record(r)
        self.assertEqual(len(c['p']), 1)                      # p: only the counted place
        self.assertEqual(c['a'][0][0], 'Berlin')              # a: kept, never counted
        self.assertEqual(c['s'], 'field')
        self.assertEqual(geo.region_of(r['geo']), 'Munich & Bavaria')
        self.assertEqual(geo.area_tokens(c).count('c:DE'), 1)
        self.assertNotIn('t:DE:Berlin', geo.area_tokens(c))

    def test_the_other_order_counts_elsewhere(self):
        r = ladder.place_role(role(location='Berlin | Munich'), INDEX)
        self.assertEqual(geo.region_of(r['geo']), 'Germany (Other)')
        self.assertNotIn('bavaria', geo.scopes_of(r['geo']))


class RawNamesTest(unittest.TestCase):
    def test_an_unknown_name_is_kept_raw_and_flagged(self):
        r = ladder.place_role(role(location='Evendale'), INDEX)
        self.assertIsNone(r['place_source'])
        self.assertEqual(r['unresolved'], ['Evendale'])
        self.assertEqual(ladder.record(r)['u'], ['Evendale'])
        self.assertEqual(ladder.raw_pieces('Location not stated'), [])
        self.assertEqual(ladder.raw_pieces('3 Locations'), [])
        self.assertEqual(ladder.raw_pieces('Remote | Evendale'), ['Evendale'])

    def test_known_beside_unknown_keeps_both(self):
        r = ladder.place_role(role(location='Munich; Evendale'), INDEX)
        self.assertEqual(city(r), ('Munich', 'DE'))
        self.assertEqual(r['unresolved'], ['Evendale'])


class PageRungTest(unittest.TestCase):
    def test_page_places_give_the_place_when_the_field_names_none(self):
        r = ladder.place_role(role(location='Location not stated', url='https://x.example/job/9'), INDEX, {'https://x.example/job/9': ['Zebrak, Czechia']})
        self.assertEqual((r['place_source'], city(r)), ('page', ('Zebrak', 'CZ')))

    def test_the_address_is_a_page_signal(self):
        g = ladder.url_place('https://jobs.ikea.com/en/job/ulm/lagerleiter-w-m-d-vollzeit/24107/104016746976')
        self.assertEqual(g['places'][0]['city'], 'Ulm')
        g = ladder.url_place('https://wd3.myworkdaysite.com/job/Lowell-Massachusetts-US/Director-of-Software-Engineering---Product_R00272336')
        self.assertEqual((g['places'][0]['city'], g['places'][0]['country']), ('Lowell', 'US'))
        self.assertIsNone(ladder.url_place('https://example.com/job/engineer-12345/apply'))

    def test_a_finer_page_place_refines_a_country_only_field_but_never_contradicts_it(self):
        det = {'https://x.example/job/1': ['Taufkirchen, Bavaria, Germany']}
        r = ladder.place_role(role(location='Germany', url='https://x.example/job/1'), INDEX, det)
        self.assertEqual((r['place_source'], city(r)), ('page', ('Taufkirchen', 'DE')))
        r = ladder.place_role(role(location='France', url='https://x.example/job/1'), INDEX, det)
        self.assertEqual((r['place_source'], r['geo']['places'][0]['country']), ('field', 'FR'))


class TextRungTest(unittest.TestCase):
    def test_a_city_in_the_title(self):
        r = ladder.place_role(role(title='Test Engineer (m/f/d) Gilching'), INDEX)
        self.assertEqual((r['place_source'], city(r)), ('text', ('Gilching', 'DE')))
        r = ladder.place_role(role(title='Engineer - Toulouse'), INDEX)
        self.assertEqual(city(r), ('Toulouse', 'FR'))

    def test_a_role_word_is_no_town(self):
        # "Engineer" is also a village in Kenya's gazetteer
        r = ladder.place_role(role(title='Member of Product Staff, Engineer'), INDEX)
        self.assertIsNone(r['place_source'])

    def test_a_label_in_the_description(self):
        d = 'About us\nStandort: Taufkirchen bei München\nYour tasks'
        r = ladder.place_role(role(description=d), INDEX)
        self.assertEqual((r['place_source'], city(r)), ('text', ('Taufkirchen', 'DE')))
        r = ladder.place_role(role(description='We are based in Hamburg and grow fast.'), INDEX)
        self.assertEqual(city(r), ('Hamburg', 'DE'))

    def test_first_named_wins_and_the_others_are_additional(self):
        r = ladder.place_role(role(description='Standort: Hamburg\nStandort: Berlin'), INDEX)
        self.assertEqual(city(r), ('Hamburg', 'DE'))
        self.assertEqual([p['city'] for p in r['additional_places']], ['Berlin'])

    def test_a_bare_city_in_the_description_is_not_taken(self):
        # measured about 30 % right: company boilerplate ("customers in Munich"); a feature for the decision model, not a place
        r = ladder.place_role(role(description='Our customers in Munich, Paris and Tokyo trust us.'), INDEX)
        self.assertIsNone(r['place_source'])

    def test_an_employers_single_site_in_the_description_counts_a_list_of_sites_does_not(self):
        sites = {'Acme': {'taufkirchen': geo.resolve('Taufkirchen, Germany')['places'][0], 'ulm': geo.resolve('Ulm, Germany')['places'][0]}}
        one = ladder.place_role(role(description='Join the team in Taufkirchen today.'), INDEX, sites=sites)
        self.assertEqual((one['place_source'], city(one)), ('text', ('Taufkirchen', 'DE')))
        many = ladder.place_role(role(description='We work in Taufkirchen and Ulm.'), INDEX, sites=sites)
        self.assertIsNone(many['place_source'])


class InferTest(unittest.TestCase):
    def rows(self, n_a, n_b, company='Acme'):
        a = geo.resolve('Ulm, Germany')['places'][0]
        b = geo.resolve('Berlin, Germany')['places'][0]
        return [dict(company=company, place=a)] * n_a + [dict(company=company, place=b)] * n_b

    def test_dominant_site_with_enough_roles(self):
        u = ladder.infer_sites(self.rows(8, 2))
        self.assertEqual(u['Acme'][0]['city'], 'Ulm')

    def test_thresholds_hold_it_back(self):
        self.assertEqual(ladder.infer_sites(self.rows(3, 1)), {})      # fewer than 5 placed roles
        self.assertEqual(ladder.infer_sites(self.rows(5, 4)), {})      # no clear lead
        self.assertEqual(ladder.infer_sites(self.rows(6, 5)), {})      # share under 60 % of 11 and lead under 2x

    def test_an_inferred_place_is_never_stated(self):
        g = ladder.inferred_geo(geo.resolve('Ulm, Germany')['places'][0], 0.8, 10)
        c = geo.compact(g)
        self.assertEqual((c['i'], c['pr'], c['s']), (1, 1, 'inferred'))
        self.assertEqual(geo.region_of(g), '')
        self.assertEqual(geo.scopes_of(g), ['worldwide'])


class CompactTest(unittest.TestCase):
    def test_compact_counts_the_first_place_only(self):
        g = geo.resolve('Paris | Tokyo | Munich')
        c = geo.compact(g)
        self.assertEqual(len(c['p']), 1)
        self.assertEqual([x[0] for x in c['a']], ['Tokyo', 'Munich'])
        self.assertEqual(c['l'], 'city')


if __name__ == '__main__':
    unittest.main()
