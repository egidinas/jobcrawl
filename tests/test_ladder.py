"""The place ladder (jobcrawl/geo/ladder.py): rung by rung, the first-place rule, raw unknown names, the inferred threshold."""
import tempfile
import unittest
from pathlib import Path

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


    def test_continent_is_stated_and_limits_refinement(self):
        row = role(location='Europe')
        self.assertEqual(ladder.record(ladder.place_role(row, INDEX))['p'][0][-1], 'EU')
        for text, expected in [('Boston, USA', ('', '')), ('Berlin, Germany', ('Berlin', 'DE'))]:
            self.assertEqual(city(ladder.place_role(row, INDEX, {row['url']: [text]})), expected)

    def test_refinement_keeps_remote_additional_places_and_unresolved_page_text(self):
        row = role(location='Germany (Remote) | Tokyo')
        both = {'places': ['Berlin, Germany', 'Tokyo', 'Evendale']}
        from_page = ladder.place_role(row, INDEX, {row['url']: both})
        from_text = ladder.place_role(dict(row, title='Engineer - Berlin'), INDEX, {row['url']: ['Evendale']})
        for source, result in [('page', from_page), ('text', from_text)]:
            rec = ladder.record(result)
            self.assertEqual((rec['s'], rec['r'], rec['u']), (source, 1, ['Evendale']))
            self.assertEqual((rec['p'][0][0], [p[0] for p in rec['a']]), ('Berlin', ['Tokyo']))

    def test_remote_only_page_read_survives_inference(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            url = 'https://example.com/remote'
            hist = 'url\tstatus\tcompany\ttitle\tlocation\n' + ''.join(
                f'https://example.com/{i}\topen\tAcme\tEngineer\tBerlin\n' for i in range(5))
            (path / 'scan-history.tsv').write_text(hist + f'{url}\topen\tAcme\tEngineer\t\n')
            (path / 'place-detail.json').write_text('{"https://example.com/remote":{"ok":true,"remote":true,"places":["Evendale"]}}')
            records, _ = ladder.run(path, say=lambda _: None)
        self.assertEqual((records[url]['s'], records[url]['r'], records[url]['u']), ('inferred', 1, ['Evendale']))

    def test_country_only_text_hit_does_not_count_as_city_right(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            url = 'https://example.com/job/1'
            (path / 'scan-history.tsv').write_text('url\tstatus\tcompany\ttitle\tlocation\n'
                                                   f'{url}\topen\tAcme\tEngineer Germany\tBerlin\n')
            (path / 'jd').mkdir()
            (path / 'jd' / ladder.jd_name(url)).write_text('')
            scores = ladder.measure_text(path, say=lambda _: None)['no sites']
        self.assertEqual((scores['country_ok_title'], scores['city_ok_title']), (1, 0))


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

    def test_labels_match_whole_words_and_keep_alternatives(self):
        self.assertIsNone(ladder.place_role(role(description='Support: Munich'), INDEX)['place_source'])
        for label in ('Location', 'Ort'):
            r = ladder.place_role(role(description=f'{label}: Munich / Berlin'), INDEX)
            self.assertEqual(city(r), ('Munich', 'DE'))
            self.assertEqual([p['city'] for p in r['additional_places']], ['Berlin'])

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

    def test_broader_stated_places_count_in_all_thresholds(self):
        germany = dict(company='Acme', place=geo.resolve('Germany')['primary'])
        bavaria = dict(company='Acme', place=geo.resolve('Bavaria')['primary'])
        self.assertEqual(ladder.infer_sites(self.rows(3, 0) + [germany, bavaria])['Acme'][1:], (0.6, 5))
        self.assertEqual(ladder.infer_sites(self.rows(3, 0) + [germany, germany]), {})
        self.assertEqual(ladder.infer_sites([germany] * 5), {})

    def test_an_inferred_place_is_never_stated(self):
        g = ladder.inferred_geo(geo.resolve('Ulm, Germany')['places'][0], 0.8, 10)
        c = geo.compact(g)
        self.assertEqual((c['i'], c['pr'], c['s']), (1, 1, 'inferred'))
        self.assertEqual(geo.region_of(g), '')
        self.assertEqual(geo.scopes_of(g), ['worldwide'])


class CompactTest(unittest.TestCase):
    def test_country_only_places_stay_in_source_order_and_can_refine(self):
        self.assertEqual([p['country'] for p in geo.resolve('Germany | France | USA')['places']], ['DE', 'FR', 'US'])
        self.assertEqual(geo.resolve('USA - San Francisco')['primary']['city'], 'San Francisco')

    def test_compact_counts_the_first_place_only(self):
        g = geo.resolve('Paris | Tokyo | Munich')
        c = geo.compact(g)
        self.assertEqual(len(c['p']), 1)
        self.assertEqual([x[0] for x in c['a']], ['Tokyo', 'Munich'])
        self.assertEqual(c['l'], 'city')


if __name__ == '__main__':
    unittest.main()


def test_state_anchor_not_replaced_by_unknown_state():
    coarse = ladder.read_field('Bavaria')
    fine = {'places': [{'city': 'Kreuzberg', 'area': '', 'state': '', 'country': 'DE', 'continent': 'EU'}]}
    assert not ladder._refines(fine, coarse)
