"""shape_of_points (even-odd across all rings, smallest shape wins), the Natural Earth builder (ne_detail) and the country locator (country_of).

The geometry cases are synthetic and always run (they need numpy). The real-data cases (Woodlands, Basel, Kehl ...) read ne_10m_admin_0_countries.zip from
JOBCRAWL_NE_DIR (default H:/AtlasData/naturalearth_10m_20261130) and are skipped with the reason when it is not there; the builder cases write a tiny
shapefile zip of their own into a temporary folder.
"""
import io
import json
import os
import struct
import tempfile
import unittest
import zipfile

from synthetic import HAVE_NUMPY, NUMPY_REASON

need_numpy = unittest.skipUnless(HAVE_NUMPY, NUMPY_REASON)
NE_DIR = os.environ.get('JOBCRAWL_NE_DIR', 'H:/AtlasData/naturalearth_10m_20261130')
NE_ZIP = os.path.join(NE_DIR, 'ne_10m_admin_0_countries.zip')


def square(x0, y0, x1, y1):
    import numpy as np
    return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], float)


@need_numpy
class ShapeOfPoints(unittest.TestCase):
    def test_hole_ring_takes_the_point_out(self):
        from jobcrawl.map import geomap as g
        rings = {'A': [square(0, 0, 10, 10), square(4, 4, 6, 6)]}                     # a square with a square hole
        got = g.shape_of_points([1, 5, 11], [1, 5, 5], rings)
        self.assertEqual(got, ['A', None, None])

    def test_enclave_gets_its_own_points(self):
        from jobcrawl.map import geomap as g
        # Brandenburg-like ring with a hole, and a Berlin-like shape filling the hole; also a surrounding shape WITHOUT the hole (a state drawn over its city-state)
        rings = {'BB': [square(0, 0, 10, 10), square(4, 4, 6, 6)], 'BE': [square(4, 4, 6, 6)], 'FULL': [square(-1, -1, 11, 11)]}
        got = g.shape_of_points([5, 1, 20], [5, 1, 20], rings)
        self.assertEqual(got[0], 'BE')                                                # in the hole of BB, inside FULL too: the smallest shape holds it
        self.assertEqual(got[1], 'BB')                                                # outside the enclave: BB (area 96) beats FULL (144)
        self.assertIsNone(got[2])

    def test_enclave_without_a_hole_in_the_outer_shape(self):
        from jobcrawl.map import geomap as g
        rings = {'OUT': [square(0, 0, 10, 10)], 'IN': [square(4, 4, 6, 6)]}           # the outer shape is not cut: the smaller one still wins inside it
        self.assertEqual(g.shape_of_points([5, 1], [5, 1], rings), ['IN', 'OUT'])

    def test_islands_and_multipolygons(self):
        from jobcrawl.map import geomap as g
        rings = {'M': [square(0, 0, 2, 2), square(5, 5, 7, 7), square(5.5, 5.5, 6.5, 6.5), square(5.8, 5.8, 6.2, 6.2)]}   # mainland, an island with a lake, an islet in the lake
        got = g.shape_of_points([1, 5.2, 5.6, 6.0, 3], [1, 5.2, 5.6, 6.0, 3], rings)
        self.assertEqual(got, ['M', 'M', None, 'M', None])

    def test_only_cc(self):
        from jobcrawl.map import geomap as g
        rings = {'a1': [square(0, 0, 4, 4)], 'b1': [square(0, 0, 4, 4)]}
        self.assertEqual(g.shape_of_points([1], [1], rings, {'a1': 'A', 'b1': 'B'}, only_cc='B'), ['b1'])

    def test_shape_area_with_holes(self):
        from jobcrawl.map import geomap as g
        self.assertAlmostEqual(g.shape_area([square(0, 0, 10, 10), square(4, 4, 6, 6)]), 96.0)
        self.assertAlmostEqual(g.shape_area([square(0, 0, 10, 10), square(4, 4, 6, 6), square(4.5, 4.5, 5.5, 5.5)]), 97.0)


@need_numpy
class LocatorGeometry(unittest.TestCase):
    def locator(self):
        from jobcrawl.map import country_of
        # A is a square with a hole, B fills the hole (an enclave country, as Lesotho in South Africa); C is an island
        return country_of.CountryLocator({'A': [square(0, 0, 10, 10), square(4, 4, 6, 6)], 'B': [square(4, 4, 6, 6)], 'C': [square(20, 0, 22, 2)]})

    def test_locate(self):
        loc = self.locator()
        self.assertEqual([loc.locate(1, 1), loc.locate(5, 5), loc.locate(21, 1), loc.locate(15, 5)], ['A', 'B', 'C', None])

    def test_hint_and_many(self):
        loc = self.locator()
        self.assertEqual(loc.locate_many([1, 5, 5], [1, 5, 5], ['A', 'A', 'B']), ['A', 'B', 'B'])    # a wrong hint does not win

    def test_from_flat(self):
        from jobcrawl.map import country_of
        doc = {'shapes': [{'id': 'A', 'kind': 'country', 'r': [[0, 0, 100000, 0, 100000, 100000, 0, 100000]]}, {'id': 'A-X', 'kind': 'region', 'r': [[0, 0, 10, 0, 10, 10]]}]}
        loc = country_of.CountryLocator.from_flat(doc)
        self.assertEqual(loc.locate(5, 5), 'A')
        self.assertNotIn('A-X', loc.rings)

    def test_country_test(self):
        from jobcrawl.map import country_of
        t = country_of.NeCountryTest(self.locator(), sea_tol_km=50)
        self.assertTrue(t('A', 1, 1))
        self.assertFalse(t('A', 5, 5))                    # in B's enclave: no border tolerance
        self.assertTrue(t('C', 22.1, 1))                  # in the sea, 11 km off the island's coast
        self.assertFalse(t('C', 25, 1))                   # in the sea, far from it
        self.assertIsNone(t('ZZ', 1, 1))                  # no outline for ZZ

    def test_places_builds_with_the_test(self):
        from jobcrawl.map import places
        t = __import__('jobcrawl.map.country_of', fromlist=['x']).NeCountryTest(self.locator())
        roles = {'r1': {'p': 'city', 'lat': 5, 'lon': 5, 'b': 'x', 'cc': 'A'}, 'r2': {'p': 'city', 'lat': 1, 'lon': 1, 'b': 'x', 'cc': 'A'}}
        doc = places.build_places(roles, [('r1', 'co', 'A', None), ('r2', 'co', 'A', None)], 'public', '', in_country=t)
        self.assertEqual(doc['counts']['wrong_country'], {'A': 1})
        self.assertEqual((doc['counts']['located'], doc['counts']['country_only']), (1, 1))


def shp_polygon_zip(records, version='9.9.9'):
    """A tiny shapefile zip: records = [(attrs dict, [rings of (lon, lat)])], rings in shapefile order (outer clockwise)."""
    body = b''
    for n, (_a, rings) in enumerate(records, 1):
        pts = [p for r in rings for p in r]
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        starts, off = [], 0
        for r in rings:
            starts.append(off); off += len(r)
        rec = struct.pack('<i4d2i', 5, min(xs), min(ys), max(xs), max(ys), len(rings), len(pts)) + struct.pack(f'<{len(starts)}i', *starts) + b''.join(struct.pack('<2d', *p) for p in pts)
        body += struct.pack('>2i', n, len(rec) // 2) + rec
    shp = struct.pack('>7i', 9994, 0, 0, 0, 0, 0, (100 + len(body)) // 2) + struct.pack('<2i8d', 1000, 5, 0, 0, 0, 0, 0, 0, 0, 0) + body
    names = list(records[0][0])
    head = struct.pack('<4BIHH20x', 3, 26, 1, 1, len(records), 33 + 32 * len(names), 1 + 40 * len(names))
    fields = b''.join(n.encode().ljust(11, b'\0') + b'C' + b'\0' * 4 + bytes([40]) + b'\0' * 15 for n in names)
    rows = b''.join(b' ' + b''.join(str(a[n]).encode('utf-8').ljust(40, b'\0') for n in names) for a, _r in records)
    dbf = head + fields + b'\r' + rows
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('t.shp', shp); z.writestr('t.dbf', dbf); z.writestr('t.cpg', 'UTF-8'); z.writestr('t.VERSION.txt', version + '\n')
        z.writestr('../evil.txt', 'ignored')                                          # a member that is not read and never written
    return buf.getvalue()


def cw(x0, y0, x1, y1):
    return [(x0, y0), (x0, y1), (x1, y1), (x1, y0), (x0, y0)]                          # clockwise = outer ring


def ccw(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]                          # counter-clockwise = hole


@need_numpy
class BuilderOnTinyZips(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.src = os.path.join(self.tmp.name, 'src')
        os.makedirs(self.src)
        a0 = [({'NAME': 'Aland', 'NAME_DE': 'Aland-DE', 'ISO_A2': '-99', 'ISO_A2_EH': 'AL', 'ADM0_A3': 'ALD'}, [cw(0, 0, 10, 10), ccw(4, 4, 6, 6)]),
              ({'NAME': 'Bland', 'NAME_DE': '', 'ISO_A2': 'BL', 'ISO_A2_EH': 'BL', 'ADM0_A3': 'BLD'}, [cw(4, 4, 6, 6)]),
              ({'NAME': 'Kosovoish', 'NAME_DE': '', 'ISO_A2': '-99', 'ISO_A2_EH': '-99', 'ADM0_A3': 'KOS'}, [cw(20, 0, 22, 2)])]
        a1 = [({'NAME': 'North', 'NAME_DE': 'Nord', 'ISO_A2': 'AL', 'ISO_3166_2': 'AL-N', 'ADM1_CODE': 'ALD-1', 'ADM0_A3': 'ALD'}, [cw(0, 5, 10, 10), ccw(4, 6, 6, 8)]),
              ({'NAME': 'South', 'NAME_DE': '', 'ISO_A2': '-99', 'ISO_3166_2': '-99', 'ADM1_CODE': 'ALD-2', 'ADM0_A3': 'ALD'}, [cw(0, 0, 10, 5)])]
        for name, recs in (('ne_10m_admin_0_countries', a0), ('ne_10m_admin_1_states_provinces', a1)):
            with open(os.path.join(self.src, name + '.zip'), 'wb') as fh:
                fh.write(shp_polygon_zip(recs, '9.9.9'))
        self.out = os.path.join(self.tmp.name, 'out')

    def tearDown(self):
        self.tmp.cleanup()

    def test_build(self):
        from jobcrawl.map import ne_detail
        idx = ne_detail.build(self.src, self.out, log=lambda m: None)
        self.assertEqual(sorted(f['id'] for f in idx['files']), ['AL', 'BL', 'XK'])         # ISO_A2_EH and the KOS fallback
        self.assertIn('9.9.9', idx['source'])
        with open(os.path.join(self.out, 'countries', 'AL.json'), encoding='utf-8') as fh:
            doc = json.load(fh)
        self.assertEqual([s['id'] for s in doc['shapes']], ['AL', 'AL-N', 'ALD-2'])         # the admin-1 id: ISO 3166-2, else the NE code
        self.assertEqual(doc['shapes'][1]['name_de'], 'Nord')
        self.assertEqual(len(doc['shapes'][0]['r']), 2)                                      # outline plus the hole ring
        self.assertEqual(doc['shapes'][0]['r'][0][:2], [0, 0])
        self.assertTrue(all(isinstance(v, int) for v in doc['shapes'][0]['r'][0]))
        # true area: 10 x 10 degrees at the equator is about 1.23 million km2, minus the 2 x 2 degree hole
        self.assertAlmostEqual(doc['km2'] / 1e6, 1.2297 - 0.0495, delta=0.03)
        self.assertEqual(idx['files'][0]['bbox'], [0.0, 0.0, 10.0, 10.0])
        # the written country file loads like a flat level file: the locator reads the pip file
        from jobcrawl.map import country_of
        loc = country_of.CountryLocator.from_file(os.path.join(self.out, 'admin0_pip.json'))
        self.assertEqual([loc.locate(1, 1), loc.locate(5, 5), loc.locate(21, 1)], ['AL', 'BL', 'XK'])

    def test_refuses_a_used_folder(self):
        from jobcrawl.map import ne_detail
        os.makedirs(self.out); open(os.path.join(self.out, 'x'), 'w').close()
        with self.assertRaises(ne_detail.NEError):
            ne_detail.build(self.src, self.out, log=lambda m: None)

    def test_area_is_not_mercator(self):
        from jobcrawl.map import ne_detail
        a_eq = ne_detail.rings_km2([__import__('numpy').array(cw(0, 0, 1, 1), float)])
        a_hi = ne_detail.rings_km2([__import__('numpy').array(cw(0, 60, 1, 61), float)])
        self.assertAlmostEqual(a_hi / a_eq, 0.5, delta=0.03)                                  # a degree cell at 60 N is half as large


@need_numpy
@unittest.skipUnless(os.path.exists(NE_ZIP), f'{NE_ZIP} is not there (set JOBCRAWL_NE_DIR)')
class RealBorders(unittest.TestCase):
    loc = None

    @classmethod
    def setUpClass(cls):
        from jobcrawl.map import country_of
        cls.loc = country_of.CountryLocator.from_file(NE_ZIP)

    def test_border_towns(self):
        for name, lat, lon, cc in [('Woodlands SG', 1.436, 103.786, 'SG'), ('Johor Bahru', 1.4927, 103.7414, 'MY'), ('Basel', 47.5596, 7.5886, 'CH'),
                                   ('Geneva', 46.2044, 6.1432, 'CH'), ('Luxembourg', 49.6116, 6.1319, 'LU'), ('Strasbourg', 48.5734, 7.7521, 'FR'),
                                   ('Kehl', 48.5726, 7.8155, 'DE'), ('Singapore CBD', 1.2800, 103.8500, 'SG'), ('Munich', 48.1374, 11.5755, 'DE')]:
            with self.subTest(name):
                self.assertEqual(self.loc.locate(lon, lat), cc)

    def test_hint_does_not_override_the_polygon(self):
        self.assertEqual(self.loc.locate(103.786, 1.436, hint='MY'), 'SG')

    def test_country_test_on_the_real_outlines(self):
        from jobcrawl.map import country_of
        t = country_of.NeCountryTest(self.loc)
        self.assertFalse(t('MY', 103.786, 1.436))             # Woodlands is not Malaysia, however close the border
        self.assertTrue(t('SG', 103.786, 1.436))


if __name__ == '__main__':
    unittest.main()
