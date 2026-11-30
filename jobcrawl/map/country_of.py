"""country_of: the country of a lon/lat by point in polygon against Natural Earth 10m admin-0 (instead of the coarse world outlines of geo-map-worldwide.json,
which put Woodlands (Singapore) in Malaysia).

    loc = CountryLocator.from_file(path)       path: ne_10m_admin_0_countries.zip, or the flat admin0_pip.json written by `jobcrawl ne-detail`
    loc.locate(103.786, 1.436)                 -> 'SG'   (None: in no country, the sea or a gap)
    loc.locate_many(lons, lats, hints=None)    -> list of codes; a hint (the expected country) is tried first, which is the fast path for a place file

A country is the even-odd union of all its rings (holes and islands are rings of their own). Countries are found through a bbox grid, so ~65k points are fast;
distinct points are cached. NeCountryTest wraps a locator in the (cc, lon, lat) -> True / False / None form that places.build_places takes as in_country.
Needs numpy (the map / embed extra); places.py imports this module only when the NE check is asked for.
"""
import json
import math

import numpy as np

CELL = 2.0          # degrees: the bbox grid
SEA_TOL_KM = 5.0    # NeCountryTest: a point in no country counts for cc when it lies this close to cc's outline (a pier, a coastal site a 10m outline leaves in the sea)


class CountryLocator:
    def __init__(self, shapes):
        """shapes: {country id: [ring (n, 2) lon/lat arrays]}."""
        self.rings = {}
        self.grid = {}
        self.cache = {}
        for cid, rs in shapes.items():
            rs = [np.asarray(r, float) for r in rs if len(r) >= 3]
            if not rs:
                continue
            self.rings[cid] = [(r, r.min(0), r.max(0)) for r in rs]
            for r, lo, hi in self.rings[cid]:
                for gx in range(int(lo[0] // CELL), int(hi[0] // CELL) + 1):
                    for gy in range(int(lo[1] // CELL), int(hi[1] // CELL) + 1):
                        cell = self.grid.setdefault((gx, gy), [])
                        if cid not in cell:
                            cell.append(cid)

    # ---- building
    @classmethod
    def from_flat(cls, doc):
        """doc: the parsed flat file (shapes with id, r = flat 1e-4 degree rings); only shapes of kind country (or no kind) count."""
        shapes = {}
        for s in doc.get('shapes', []):
            if s.get('kind', 'country') != 'country':
                continue
            for flat in s.get('r') or []:
                a = np.asarray(flat, float).reshape(-1, 2) / 1e4
                shapes.setdefault(s['id'], []).append(a)
        return cls(shapes)

    @classmethod
    def from_file(cls, path):
        if path.lower().endswith('.zip'):
            from jobcrawl.map import ne_detail
            admin0, _v = ne_detail.load_admin0(path)
            return cls({cid: c['rings'] for cid, c in admin0.items()})
        with open(path, encoding='utf-8') as fh:
            return cls.from_flat(json.load(fh))

    # ---- queries
    @staticmethod
    def _odd(rs, lon, lat):
        """Inside an odd number of the rings (even-odd), the ring bbox first."""
        n = 0
        for r, lo, hi in rs:
            if lon < lo[0] or lon > hi[0] or lat < lo[1] or lat > hi[1]:
                continue
            x1, y1 = r[:, 0], r[:, 1]
            x2, y2 = np.roll(x1, -1), np.roll(y1, -1)
            cross = (y1 > lat) != (y2 > lat)
            if not cross.any():
                continue
            xi = x1[cross] + (lat - y1[cross]) * (x2[cross] - x1[cross]) / (y2[cross] - y1[cross])
            n += int((lon < xi).sum())
        return n % 2 == 1

    def contains(self, cid, lon, lat):
        rs = self.rings.get(cid)
        return bool(rs) and self._odd(rs, lon, lat)

    def locate(self, lon, lat, hint=None):
        key = (round(lon, 5), round(lat, 5), hint)
        if key in self.cache:
            return self.cache[key]
        out = None
        if hint and self.contains(hint, lon, lat):
            out = hint
        else:
            for cid in self.grid.get((int(lon // CELL), int(lat // CELL)), ()):
                if cid != hint and self.contains(cid, lon, lat):
                    out = cid
                    break
        self.cache[key] = out
        return out

    def locate_many(self, lons, lats, hints=None):
        hints = hints or [None] * len(lons)
        return [self.locate(float(x), float(y), h) for x, y, h in zip(lons, lats, hints)]

    def distance_km(self, cid, lon, lat):
        """Distance from the point to the outline of country cid in km (equirectangular; inf when the country has no outline)."""
        rs = self.rings.get(cid)
        if not rs:
            return math.inf
        kx = 111.32 * max(0.2, math.cos(math.radians(lat))); ky = 110.57
        best = math.inf
        for r, lo, hi in rs:
            gx, gy = 200.0 / kx, 200.0 / ky                                # skip rings more than ~200 km away
            if lon < lo[0] - gx or lon > hi[0] + gx or lat < lo[1] - gy or lat > hi[1] + gy:
                continue
            ax, ay = (r[:, 0] - lon) * kx, (r[:, 1] - lat) * ky
            bx, by = np.roll(ax, -1), np.roll(ay, -1)
            vx, vy = bx - ax, by - ay
            L2 = vx * vx + vy * vy
            t = np.clip(np.where(L2 > 0, -(ax * vx + ay * vy) / np.where(L2 > 0, L2, 1), 0.0), 0, 1)
            d = np.hypot(ax + t * vx, ay + t * vy)
            best = min(best, float(d.min()))
        return best


class NeCountryTest:
    """The in_country callable of places.build_places on the NE outlines: True when the point is in cc (or in no country and within SEA_TOL_KM of cc's coast),
    False when it lies in another country (no border tolerance: that is the point of the 10m outlines) or out at sea, None when cc has no outline."""
    def __init__(self, locator, sea_tol_km=SEA_TOL_KM):
        self.loc, self.sea_tol_km = locator, sea_tol_km

    def __call__(self, cc, lon, lat):
        if cc not in self.loc.rings:
            return None
        got = self.loc.locate(lon, lat, hint=cc)
        if got == cc:
            return True
        if got is None:
            return self.loc.distance_km(cc, lon, lat) <= self.sea_tol_km
        return False
