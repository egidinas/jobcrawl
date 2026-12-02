"""Shared borders of the Places map (jobcrawl geomap): two areas that touch in the source data keep ONE border line after the simplification.

Fixture tests/fixtures/nuts3_munich.json: six neighbouring Bavarian districts (the city of Munich and its ring) and three counties of Baden-Wuerttemberg
(the overlay of a Bavaria scope), as GISCO's NUTS 1:1M outlines ('raw': neighbours share their border vertices) and as the shared place module's
levels_l3.json outlines ('levels': each county simplified on its own, so neighbours do NOT share their vertices). The pipeline gets the shapes
the way the build gives them: geo_base's districts (and sh['nuts3']), then the shared file's counties. Needs numpy and shapely (skipped without).
"""
import inspect
import json
import os
import unittest
from unittest import mock

from synthetic import HAVE_NUMPY, NUMPY_REASON

try:
    import shapely.geometry as sg
    from shapely.ops import unary_union
    HAVE_SHAPELY = True
except ImportError:  # pragma: no cover
    HAVE_SHAPELY = False

HERE = os.path.dirname(os.path.abspath(__file__))
SCOPE = {'id': 'bavaria', 'match': {'country': 'DE', 'admin1': 'Bavaria'}}
BAVARIA = ['DE212', 'DE21H', 'DE217', 'DE21C', 'DE218', 'DE21B']
BW = ['DE111', 'DE112', 'DE113']
need = unittest.skipUnless(HAVE_NUMPY and HAVE_SHAPELY, NUMPY_REASON if not HAVE_NUMPY else 'shapely is not installed')


def silent(message):
    pass


def load():
    with open(os.path.join(HERE, 'fixtures', 'nuts3_munich.json'), encoding='utf-8') as fh:
        return json.load(fh)


def run_scope():
    """(output of scope_map, raw rings by id) for the fixture, the way build() calls geo_base and geomap."""
    import numpy as np
    from jobcrawl.map import geomap as g
    d = load()
    raw = {i: [[tuple(p) for p in r] for r in rings] for i, rings in d['raw'].items()}
    counties = []
    for s in d['levels']:
        rings = [[(flat[i] / 1e4, flat[i + 1] / 1e4) for i in range(0, len(flat) - 1, 2)] for flat in s['r']]
        counties.append({'id': s['id'], 'cc': 'DE', 'name': s['name'], 'de': s['name'], 'match': [s['name']], 'kind': 'district', 'rings': rings})
    own = [{'id': i, 'cc': 'DE', 'name': i, 'de': i, 'match': [i], 'kind': 'district', 'parent': 'Bavaria', 'rings': raw[i]} for i in BAVARIA]
    sh = {'countries': [], 'states': own, 'unmatched': [], 'nuts3': raw}
    lon = [p[0] for i in BAVARIA + BW for r in raw[i] for p in r]
    lat = [p[1] for i in BAVARIA + BW for r in raw[i] for p in r]
    box = (min(lon) - 0.02, min(lat) - 0.02, max(lon) + 0.02, max(lat) + 0.02)
    sh, overlay = g.nuts3_shapes(sh, counties, silent)
    table = {}
    for i in BAVARIA:
        r = np.array(raw[i][0])
        table[i] = {'key': i, 'name': i, 'cc': 'DE', 'n': 10, 'share': 10.0, 'll': (float(r[:, 1].mean()), float(r[:, 0].mean())), 'pr': None}
    with mock.patch.object(g, 'GRID', 128):                                      # a coarse flow grid: the borders do not depend on it
        out = g.scope_map(SCOPE, box, 1.0, sh, table, [], shape_roles={}, log=silent, rivers=[], overlay=overlay, **({'lakes': ()} if 'lakes' in inspect.signature(g.scope_map).parameters else {}))
    return out, raw, box


def polys_of(rows, key='rings'):
    """{id: shapely geometry} of the output rows from the true plane positions (x, y); the first ring is the shore, the rest holes."""
    out = {}
    for r in rows:
        rings = [[(p[0], p[1]) for p in ring] for ring in r[key]]
        out[r['id']] = unary_union([sg.Polygon(q).buffer(0) for q in rings])
    return out


@need
class SharedBorders(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out, cls.raw, cls.box = run_scope()
        rows = {s['id']: s for s in cls.out['shapes'] if s['id'] in BAVARIA}
        cls.rows = rows
        cls.shapes = polys_of(rows.values())
        cls.over = polys_of(cls.out.get('counties', []))

    def test_every_county_is_drawn(self):
        self.assertEqual(sorted(self.shapes), sorted(BAVARIA))
        self.assertEqual(sorted(self.over), sorted(BW))

    def verts(self, rows, i):
        return {(round(p[0], 5), round(p[1], 5)) for r in rows[i]['rings'] for p in r}

    def neighbours(self, ids):
        from jobcrawl.map import geomap as g
        fr = g.Frame(self.box)
        pl = {i: unary_union([sg.Polygon(fr.xy([p[0] for p in r], [p[1] for p in r])).buffer(0) for r in self.raw[i]]) for i in ids}
        return [(a, b) for k, a in enumerate(ids) for b in ids[k + 1:] if pl[a].intersection(pl[b]).length > 1e-4], fr

    def test_neighbours_share_identical_border_vertices(self):
        pairs, _fr = self.neighbours(BAVARIA)
        self.assertGreaterEqual(len(pairs), 8)
        for a, b in pairs:
            va, vb = self.verts(self.rows, a), self.verts(self.rows, b)
            common = va & vb
            self.assertGreaterEqual(len(common), 2, (a, b))
            # every vertex of one outline that lies on the other outline is a vertex of the other too
            for v in va - vb:
                self.assertGreater(self.shapes[b].boundary.distance(sg.Point(v)), 2e-5, (a, b, v))
            for v in vb - va:
                self.assertGreater(self.shapes[a].boundary.distance(sg.Point(v)), 2e-5, (a, b, v))

    def test_no_gap_and_no_overlap_between_districts(self):
        total = sum(p.area for p in self.shapes.values())
        union = unary_union(list(self.shapes.values()))
        self.assertLess(total - union.area, 1e-8)                                    # overlap
        holes = sum(sg.Polygon(r).area for poly in getattr(union, 'geoms', [union]) for r in poly.interiors)
        self.assertLess(holes, 1e-8)                                                  # gaps inside the patch
        pairs, _fr = self.neighbours(BAVARIA)
        for a, b in pairs:
            self.assertLess(self.shapes[a].intersection(self.shapes[b]).area, 1e-8, (a, b))

    def test_overlay_counties_share_borders_with_each_other_and_with_districts(self):
        pairs, _fr = self.neighbours(BW)
        self.assertGreaterEqual(len(pairs), 2)
        for a, b in pairs:
            va, vb = self.verts({s['id']: s for s in self.out['counties']}, a), self.verts({s['id']: s for s in self.out['counties']}, b)
            self.assertGreaterEqual(len(va & vb), 2, (a, b))
            self.assertLess(self.over[a].intersection(self.over[b]).area, 1e-8)
        total = sum(p.area for p in self.over.values())
        self.assertLess(total - unary_union(list(self.over.values())).area, 1e-8)

    def test_junction_points_survive(self):
        """a point of the source that three or more outlines use is a vertex of each of them after the simplification"""
        _pairs, fr = self.neighbours(BAVARIA)
        use = {}
        for i in BAVARIA:
            for r in self.raw[i]:
                for p in fr.xy([q[0] for q in r], [q[1] for q in r]):
                    use.setdefault((round(float(p[0]), 5), round(float(p[1]), 5)), set()).add(i)
        junctions = {k: v for k, v in use.items() if len(v) >= 3}
        self.assertGreaterEqual(len(junctions), 3)
        for k, ids in junctions.items():
            for i in ids:
                self.assertIn(k, self.verts(self.rows, i), (k, i))

    def test_key_areas_are_marked_and_the_core_is_finer(self):
        self.assertEqual(self.rows['DE212'].get('key'), 1)                           # the city of Munich
        self.assertEqual(self.rows['DE21H'].get('key'), 1)                           # the county around it
        self.assertNotIn('key', self.rows['DE217'])
        n = lambda i: sum(len(r) for r in self.rows[i]['rings'])
        self.assertGreater(n('DE212'), 60)                                            # Munich keeps its outline's detail


@need
class FineCore(unittest.TestCase):
    def test_arcs_of_core_shapes_use_the_finer_tolerance(self):
        import numpy as np
        from jobcrawl.map import geomap as g

        class Ident:
            def apply(self, p):
                return np.asarray(p, float)
        # two squares with a wavy common border (amplitude 0.004), a third square touching only the right one
        ys = np.linspace(0, 1, 41)
        wave = [(0.5 + 0.004 * (-1) ** k, y) for k, y in enumerate(ys)]
        left = np.array([(0, 0)] + wave + [(0, 1)], float)
        right = np.array([(1, 0), (1, 1)] + wave[::-1], float)
        far = np.array([(1, 0), (2, 0), (2, 1), (1, 1)], float)
        rings = {'L': [left], 'R': [right], 'F': [far]}
        coarse = g.weld_rings(rings, 0.01, 0.1, Ident(), Ident())
        fine = g.weld_rings(rings, 0.01, 0.1, Ident(), Ident(), fine=({'L'}, 0.0005))
        nl_c, nl_f = len(coarse['L'][0][0]), len(fine['L'][0][0])
        self.assertGreater(nl_f, nl_c + 10)                                           # the core's shared border keeps its wiggles
        shared = {tuple(p) for p in fine['L'][0][0]} & {tuple(p) for p in fine['R'][0][0]}
        self.assertGreater(len(shared), 30)                                           # the neighbour outside the core shares that finer arc
        self.assertEqual(len(coarse['F'][0][0]), len(fine['F'][0][0]))                # an arc no core shape uses keeps the coarse tolerance


class RawCounties(unittest.TestCase):
    def test_raw_geometry_only_for_the_same_code_and_county(self):
        from jobcrawl.map import geomap as g
        sq = lambda x: [(x, 0.0), (x + 1, 0.0), (x + 1, 1.0), (x, 1.0), (x, 0.0)]
        counties = [{'id': 'DEG0K', 'name': 'Saale-Orla-Kreis', 'de': 'x', 'rings': [sq(0)], 'kind': 'district'},
                    {'id': 'DEG0F', 'name': 'Kyffhäuserkreis', 'de': 'x', 'rings': [sq(5)], 'kind': 'district'},
                    {'id': 'DE212', 'name': 'München (city)', 'de': 'x', 'rings': [sq(9)], 'kind': 'district'},
                    {'id': 'DE80K', 'name': 'Landkreis Rostock', 'de': 'x', 'rings': [sq(12)], 'kind': 'district'}]
        sh = {'countries': [], 'states': [], 'nuts3': {'DEG0K': [sq(20)], 'DEG0F': [sq(30)], 'DE212': [sq(40)], 'DE80K': [sq(50)]},
              'nuts3_names': {'DEG0K': 'Saale-Orla-Kreis', 'DEG0F': 'Ilm-Kreis', 'DE212': 'München', 'DE80K': 'Rostock'}}
        _out, overlay = g.nuts3_shapes(sh, counties, silent)
        x0 = {c['id']: c['rings'][0][0][0] for c in overlay}
        self.assertEqual(x0, {'DEG0K': 20, 'DEG0F': 5, 'DE212': 40, 'DE80K': 50})     # DEG0F is another county in the 2021 source: it keeps the shared file's outline


@need
class Enclave(unittest.TestCase):
    def test_enclave_border_is_one_line_whatever_ring_start_and_direction(self):
        import numpy as np
        from jobcrawl.map import geomap as g

        class Ident:
            def apply(self, p):
                return np.asarray(p, float)
        t = np.linspace(0, 2 * np.pi, 41)[:-1]
        r = 0.1 + 0.006 * np.random.RandomState(3).rand(len(t))
        city = np.stack([0.5 + r * np.cos(t), 0.5 + r * np.sin(t)], 1)
        hole = np.roll(city, 13, axis=0)[::-1]                                        # the county's hole: another start, the other direction
        county = np.array([(0, 0), (1, 0), (1, 1), (0, 1)], float)
        out = g.weld_rings({'city': [city], 'county': [county, hole]}, 0.002, 0.5, Ident(), Ident())
        a = {tuple(np.round(p, 6)) for p in out['city'][0][0]}
        b = {tuple(np.round(p, 6)) for p in out['county'][1][0]}
        self.assertEqual(a, b)
        self.assertGreater(len(a), 8)


@need
class Islets(unittest.TestCase):
    def test_a_ring_smaller_than_the_tolerance_stays_a_ring(self):
        import numpy as np
        from jobcrawl.map import geomap as g

        class Ident:
            def apply(self, p):
                return np.asarray(p, float)
        isle = np.array([(0.5, 0.5), (0.5005, 0.5), (0.5006, 0.5004), (0.5001, 0.5005)], float)
        for roll in range(4):                                                          # whichever vertex the ring starts at
            out = g.weld_rings({'isle': [np.roll(isle, roll, axis=0)]}, 0.01, 0.5, Ident(), Ident())
            self.assertGreaterEqual(len(out['isle'][0][0]), 3, roll)


class WaterData(unittest.TestCase):
    def test_bundle_has_the_munich_lakes_and_rivers(self):
        from jobcrawl.map import geomap as g
        w = g.read_water()
        names = {l['name'] for l in w['lakes']}
        for n in ('Starnberger See', 'Ammersee', 'Chiemsee', 'Tegernsee', 'Staffelsee', 'Kochelsee', 'Walchensee', 'Wörthsee', 'Pilsensee', 'Bodensee'):
            self.assertIn(n, names)
        self.assertEqual({r['name'] for r in w['rivers']} >= {'Isar', 'Amper', 'Würm', 'Loisach', 'Lech', 'Inn', 'Donau', 'Altmühl', 'Main', 'Regnitz'}, True)
        self.assertIn('OpenStreetMap', json.dumps(w['source']))
        self.assertEqual([g.lake_rank(x) for x in (600, 50, 10, 2, 0.5)], [1, 3, 4, 5, 6])

    @unittest.skipUnless(HAVE_NUMPY, NUMPY_REASON)
    def test_lake_rows_are_their_own_layer(self):
        import numpy as np
        from jobcrawl.map import geomap as g

        class Ident:
            def apply(self, p):
                return np.asarray(p, float)
        frame = g.Frame((11.0, 47.8, 12.0, 48.4))
        lake = {'name': 'T', 'km2': 56.0, 'rings': [[[11.3, 47.9], [11.4, 47.9], [11.4, 48.0], [11.3, 48.0], [11.3, 47.9]],
                                                      [[11.33, 47.93], [11.36, 47.93], [11.36, 47.96], [11.33, 47.96], [11.33, 47.93]]]}
        far = {'name': 'Far', 'km2': 20.0, 'rings': [[[20, 40], [21, 40], [21, 41], [20, 41], [20, 40]]]}
        small = {'name': 'Small', 'km2': 0.5, 'rings': [[[11.5, 48.1], [11.51, 48.1], [11.51, 48.11], [11.5, 48.11], [11.5, 48.1]]]}
        rows = g.lake_rows(frame, [lake, far, small], Ident(), Ident(), 'districts', silent)
        self.assertEqual([r['name'] for r in rows], ['T', 'Small'])
        self.assertEqual(rows[0]['rank'], 3)
        self.assertEqual(len(rows[0]['rings']), 2)                                    # the shore and an island
        self.assertEqual(len(rows[0]['rings'][0][0]), 6)                              # x, y, cx, cy, mx, my
        self.assertEqual([r['name'] for r in g.lake_rows(frame, [lake, small], Ident(), Ident(), 'states', silent)], ['T'])    # a country scope: lakes of 10 km2 and more


if __name__ == '__main__':
    unittest.main()
