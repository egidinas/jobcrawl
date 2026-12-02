#!/usr/bin/env python3
"""Builds jobcrawl/map/water.json, the lakes and the small rivers the Places map draws (read by jobcrawl.map.geomap).

    python scripts/build_water_data.py --ne DIR --osm-lakes osm_lakes.json [osm_lakes2.json ...] --osm-rivers osm_rivers.json --out jobcrawl/map/water.json

Inputs (all downloaded by hand once; nothing here touches the network; shapely is needed, the build itself does not need it):
  DIR/ne_10m_lakes.geojson, DIR/ne_10m_lakes_europe.geojson   Natural Earth (public domain), https://www.naturalearthdata.com
  osm_lakes*.json, osm_rivers.json                             the Overpass API answers (`out geom`) for named lakes and rivers in Bavaria's box,
                                                               OpenStreetMap data, (c) OpenStreetMap contributors, ODbL 1.0 (see the 'source' block written to the file)
Output: {'source': {...}, 'lakes': [{'name', 'km2', 'src', 'rings': [[[lon, lat], ...] exterior then holes]}], 'rivers': [{'name', 'rank', 'lines': [[[lon, lat], ...]]}]}.
Lakes: every Natural Earth lake of at least 3000 km2 (100 km2 in Europe) and every OSM lake read; where the same lake is in several inputs the OSM outline wins, then the
Natural Earth Europe file's. Rivers: the OSM ways of the named rivers, joined per name, cut to the box and simplified (0.0003 degrees).
"""
import argparse
import datetime
import json
import math
import os

from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box, shape
from shapely.ops import linemerge, polygonize, unary_union

BOX = box(8.7, 47.1, 14.1, 50.8)
EUROPE = box(-25, 34, 45, 72)
MIN_OSM_KM2 = 0.03           # smaller waters (islets, ponds) are left out
RIVER_RANK = {'Donau': 2, 'Inn': 8, 'Main': 8, 'Isar': 9, 'Lech': 9, 'Regnitz': 10, 'Altmühl': 10, 'Mangfall': 11, 'Amper': 11, 'Loisach': 11, 'Würm': 12}
LAKE_TOL = 0.00004          # degrees (about 4 m): the build simplifies them again for the scope
RIVER_TOL = 0.0003
MIN_PIECE = 0.02            # degrees (about 2 km): shorter river pieces are left out


def km2(g):
    lat = math.radians(g.centroid.y)
    return g.area * (111.32 ** 2) * math.cos(lat)


def osm_polygon(e):
    if e['type'] == 'way':
        pts = [(p['lon'], p['lat']) for p in e.get('geometry') or []]
        return Polygon(pts) if len(pts) >= 4 and pts[0] == pts[-1] else None
    outer, inner = [], []
    for m in e.get('members') or []:
        pts = [(p['lon'], p['lat']) for p in m.get('geometry') or []]
        if len(pts) >= 2:
            (inner if m.get('role') == 'inner' else outer).append(LineString(pts))
    if not outer:
        return None
    o = unary_union(list(polygonize(linemerge(outer))))
    if inner:
        o = o.difference(unary_union(list(polygonize(linemerge(inner)))))
    return o if not o.is_empty else None


def parts(g):
    return list(g.geoms) if g.geom_type == 'MultiPolygon' else [g] if g.geom_type == 'Polygon' else []


def ring_list(p, area):
    p = p.simplify(0.003 if area >= 1000 else 0.0008 if area >= 100 else LAKE_TOL, preserve_topology=True)   # a world lake needs no 4 m detail
    return [[[round(x, 5), round(y, 5)] for x, y in r.coords] for r in [p.exterior] + list(p.interiors) if len(r.coords) >= 4]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ne', required=True)
    ap.add_argument('--osm-lakes', nargs='+', required=True)
    ap.add_argument('--osm-rivers', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()
    cand = []                                    # (priority, name, polygon, src)
    for prio, f in ((0, 'ne_10m_lakes'), (1, 'ne_10m_lakes_europe')):
        with open(os.path.join(a.ne, f + '.geojson'), encoding='utf-8') as fh:
            for ft in json.load(fh)['features']:
                p = ft['properties']
                g = shape(ft['geometry'])
                name = p.get('name') or p.get('funkyname') or ''
                name = name.title() if name.isupper() else name
                for q in parts(g):
                    a2 = km2(q)
                    if a2 >= 3000 or (a2 >= 100 and q.intersects(EUROPE)) or (prio == 1 and q.intersects(BOX) and a2 >= 5):
                        cand.append((prio, name, q, 'ne'))
    for path in a.osm_lakes:
        with open(path, encoding='utf-8') as fh:
            for e in json.load(fh)['elements']:
                if e['tags'].get('name') in ('Eisweiher',):
                    continue                       # ice ponds of breweries: not lakes
                g = osm_polygon(e)
                if g is None:
                    continue
                for q in parts(g):
                    if km2(q) < MIN_OSM_KM2:
                        continue
                    cand.append((2, e['tags'].get('name') or '', q, 'osm'))
    cand.sort(key=lambda c: (-c[0], -c[2].area))     # OSM first, then the Europe file, then the world file; larger first
    kept = []
    for prio, name, q, src in cand:
        if not q.is_valid:
            q = q.buffer(0)
        dup = False
        for _p, _n, k, _s in kept:
            if k.intersects(q) and k.intersection(q).area > 0.3 * min(k.area, q.area):
                dup = True
                break
        if not dup:
            kept.append((prio, name, q, src))
    lakes = []
    for prio, name, q, src in kept:
        rings = ring_list(q, km2(q))
        if name == 'Speichersee' and 11.6 < q.centroid.x < 11.8 and 48.15 < q.centroid.y < 48.3:
            name = 'Ismaninger Speichersee'
        if rings and name:
            lakes.append({'name': name, 'km2': round(km2(q), 3), 'src': src, 'rings': rings})
    lakes.sort(key=lambda l: -l['km2'])
    with open(a.osm_rivers, encoding='utf-8') as fh:
        ways = json.load(fh)['elements']
    rivers = []
    for name, rank in RIVER_RANK.items():
        lines = [LineString([(p['lon'], p['lat']) for p in w['geometry']]) for w in ways if w['tags'].get('name') == name and len(w.get('geometry') or []) >= 2]
        if not lines:
            continue
        m = linemerge(lines)
        m = m.intersection(BOX)
        segs = list(m.geoms) if hasattr(m, 'geoms') else [m]
        out = []
        for s in segs:
            if s.geom_type != 'LineString' or s.length < MIN_PIECE:
                continue                        # stubs of weirs and side arms
            s = s.simplify(RIVER_TOL, preserve_topology=False)
            out.append([[round(x, 5), round(y, 5)] for x, y in s.coords])
        if out:
            rivers.append({'name': name, 'rank': rank, 'lines': out})
    doc = {'source': {
        'built': datetime.date.today().isoformat(),
        'lakes': ['Natural Earth 1:10m lakes and lakes_europe, public domain, naturalearthdata.com (nvkelso/natural-earth-vector)',
                  'OpenStreetMap, ODbL 1.0, (c) OpenStreetMap contributors, openstreetmap.org/copyright, via the Overpass API (named lakes and reservoirs of Bavaria and its surroundings)'],
        'rivers': ['OpenStreetMap, ODbL 1.0, (c) OpenStreetMap contributors, via the Overpass API (waterway=river, named: ' + ', '.join(RIVER_RANK) + ')'],
        'attribution': '(c) OpenStreetMap contributors (ODbL); Natural Earth',
        'rank': 'lakes: km2 >= 500 -> 1, >= 100 -> 2, >= 20 -> 3, >= 5 -> 4, >= 1 -> 5, smaller 6; rivers: scalerank-like, small ones 10 to 12'},
        'lakes': lakes, 'rivers': rivers}
    with open(a.out, 'w', encoding='utf-8') as fh:
        json.dump(doc, fh, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(lakes)} lakes ({sum(len(r) for l in lakes for r in l["rings"])} points), {len(rivers)} rivers ({sum(len(l) for r in rivers for l in r["lines"])} points) -> {a.out} ({os.path.getsize(a.out)} bytes)')


if __name__ == '__main__':
    main()
