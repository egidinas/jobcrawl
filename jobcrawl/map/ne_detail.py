"""ne_detail (jobcrawl ne-detail): per-country detail files from Natural Earth 10m (public domain), in the flat level-file format of the place module.

Reads ne_10m_admin_0_countries.zip, ne_10m_admin_1_states_provinces.zip (and with --land ne_10m_land.zip) and writes into --out (never into tracked data):

    index.json            {source, version, built, files: [{id, name, file, bbox [lon0, lat0, lon1, lat1], km2, bytes, regions}], world}
    countries/<CC>.json   {"id", "name", "name_de", "km2", "source", "version", "shapes": [{id, name, name_de, cc, kind, km2, r}, ...]}
                          the country outline (kind 'country', id = CC) and its admin-1 regions (kind 'region', id = ISO 3166-2 or the NE adm1_code)
    world.json            admin-0 only, simplified for the world view (same shape format)
    admin0_pip.json       admin-0 only, lightly simplified: the file CountryLocator (jobcrawl/map/country_of.py) reads for point-in-country lookups
    land.json             (--land) the 10m land mask, simplified like world.json

Shape format = what loadFlat / flatShape (web/assets/place/place.esm.js) reads from levels_l3.json: r is a list of rings, each a flat list
[lon * 1e4, lat * 1e4, lon * 1e4, ...] (integers, not repeated at the end), filled even-odd (holes are rings). Latitudes are clamped to the Web Mercator
limit (85.0511) so the page's projection stays finite. Extra keys (name_de, km2, kind) are ignored by the loader.

The zips are untrusted data: nothing is extracted to disk; the .shp / .dbf / VERSION members are read from the archive into memory by the minimal readers
below (no third-party code). Areas are true (spherical equal-area on the authalic sphere, R = 6371.0088 km), not Web Mercator.
"""
import datetime as _dt
import hashlib
import io
import json
import math
import os
import re
import struct
import sys
import time
import zipfile

R_KM = 6371.0088
LAT_MAX = 85.0511
TOL_DETAIL = 0.004      # degrees (about 450 m): country files, readable at city zoom
TOL_PIP = 0.0003        # degrees (about 35 m): the point-in-country file
TOL_WORLD = 0.04        # degrees (about 4 km): the world view
TOL_LAND = 0.02
MIN_RING_KM2 = {'detail': 0.02, 'pip': 0.0, 'world': 60.0, 'land': 30.0}      # smaller rings go, unless a shape would be left with none
MAX_MEMBER = 400 * 1024 * 1024
# NE rows with no ISO alpha-2 of their own (ISO_A2 and ISO_A2_EH both -99): the ADM0_A3 maps to the code the site uses; anything else keeps its A3 (never collides with an alpha-2)
A3_FALLBACK = {'KOS': 'XK'}


class NEError(Exception):
    pass


def log(msg):
    print(msg, flush=True)


# ---- the archives and the shapefile readers
def sha256_of(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for b in iter(lambda: fh.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def read_zip(path):
    """{lower-case member name: bytes} of the .shp / .dbf / .cpg / VERSION members of a Natural Earth zip, read into memory (no path from the archive is ever used)."""
    out = {}
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            name = info.filename.replace('\\', '/').rsplit('/', 1)[-1].lower()
            if info.is_dir() or not name.endswith(('.shp', '.dbf', '.cpg', '.version.txt')):
                continue
            if info.file_size > MAX_MEMBER:
                raise NEError(f'{path}: member {name} is {info.file_size} bytes, over the cap')
            out[name] = z.read(info)
    return out


def zip_version(members):
    for k, v in members.items():
        if k.endswith('.version.txt'):
            return v.decode('utf-8', 'replace').strip().splitlines()[0].strip()
    return ''


def read_shp(data):
    """The polygons of a shapefile (type 5 / 15 / 25): a list of rings per record, each ring a numpy array (n, 2) of lon, lat, in file order (outer rings clockwise, holes counter-clockwise)."""
    import numpy as np
    if len(data) < 100 or struct.unpack('>i', data[:4])[0] != 9994:
        raise NEError('not a shapefile')
    pos, out = 100, []
    while pos + 8 <= len(data):
        _num, words = struct.unpack('>ii', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + 2 * words]
        pos += 8 + 2 * words
        st = struct.unpack('<i', body[:4])[0]
        if st == 0:
            out.append([])
            continue
        if st not in (5, 15, 25):
            raise NEError(f'shape type {st} is not a polygon')
        nparts, npts = struct.unpack('<ii', body[36:44])
        parts = list(struct.unpack(f'<{nparts}i', body[44:44 + 4 * nparts])) + [npts]
        xy = np.frombuffer(body, '<f8', 2 * npts, 44 + 4 * nparts).reshape(npts, 2)
        out.append([xy[parts[i]:parts[i + 1]].copy() for i in range(nparts) if parts[i + 1] - parts[i] >= 3])
    return out


def read_dbf(data, encoding='utf-8'):
    """The records of a dBASE III file as a list of dicts (strings stripped; numbers left as text)."""
    nrec, hlen, rlen = struct.unpack('<IHH', data[4:12])
    fields, pos = [], 32
    while data[pos] != 0x0D:
        name = data[pos:pos + 11].split(b'\0')[0].decode('ascii', 'replace')
        fields.append((name, data[pos + 16]))
        pos += 32
    rows = []
    for i in range(nrec):
        rec = data[hlen + i * rlen:hlen + (i + 1) * rlen]
        off, row = 1, {}
        for name, n in fields:
            row[name.lower()] = rec[off:off + n].split(b'\0')[0].decode(encoding, 'replace').strip()
            off += n
        rows.append(row)
    return rows


def read_layer(path):
    """(records, rings per record, version) of a Natural Earth polygon zip."""
    m = read_zip(path)
    shp = next((v for k, v in m.items() if k.endswith('.shp')), None)
    dbf = next((v for k, v in m.items() if k.endswith('.dbf')), None)
    if shp is None or dbf is None:
        raise NEError(f'{path}: no .shp / .dbf inside')
    cpg = next((v for k, v in m.items() if k.endswith('.cpg')), b'utf-8').decode('ascii', 'replace').strip() or 'utf-8'
    recs, geoms = read_dbf(dbf, cpg), read_shp(shp)
    if len(recs) != len(geoms):
        raise NEError(f'{path}: {len(recs)} records but {len(geoms)} shapes')
    return recs, geoms, zip_version(m)


# ---- geometry
def ring_signed_area_km2(r):
    """Spherical equal-area (authalic sphere) signed area of a lon/lat ring, positive counter-clockwise."""
    import numpy as np
    lon = np.radians(r[:, 0]); lat = np.radians(np.clip(r[:, 1], -90, 90))
    lon2, lat2 = np.roll(lon, -1), np.roll(lat, -1)
    dl = lon2 - lon
    dl = (dl + np.pi) % (2 * np.pi) - np.pi
    return -float((dl * (2 + np.sin(lat) + np.sin(lat2))).sum()) * R_KM ** 2 / 2


def rings_km2(rings):
    """True area of a polygon in km2: shapefile orientation (outer clockwise, holes counter-clockwise), so the signed areas just add up; falls back to the absolute sum when the orientation is odd."""
    total = -sum(ring_signed_area_km2(r) for r in rings)
    return total if total > 0 else sum(abs(ring_signed_area_km2(r)) for r in rings)


def dp_simplify(pts, tol):
    """Douglas-Peucker on an open polyline (numpy (n, 2)); iterative, numpy per segment. Returns the kept points."""
    import numpy as np
    n = len(pts)
    if n <= 2 or tol <= 0:
        return pts
    keep = np.zeros(n, bool); keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        i, j = stack.pop()
        if j - i < 2:
            continue
        seg = pts[i + 1:j]
        a, b = pts[i], pts[j]
        d = b - a
        L = math.hypot(d[0], d[1])
        if L == 0:
            dist = np.hypot(seg[:, 0] - a[0], seg[:, 1] - a[1])
        else:
            dist = np.abs(d[0] * (seg[:, 1] - a[1]) - d[1] * (seg[:, 0] - a[0])) / L
        k = int(dist.argmax())
        if dist[k] > tol:
            k += i + 1
            keep[k] = True
            stack.append((i, k)); stack.append((k, j))
    return pts[keep]


def simplify_ring(r, tol):
    """A closed ring (no repeated end point) simplified: split at the point farthest from the first, simplify both halves."""
    import numpy as np
    if r[0][0] == r[-1][0] and r[0][1] == r[-1][1]:
        r = r[:-1]
    if len(r) <= 4 or tol <= 0:
        return r
    d = np.hypot(r[:, 0] - r[0, 0], r[:, 1] - r[0, 1])
    k = int(d.argmax())
    a = dp_simplify(r[:k + 1], tol)
    b = dp_simplify(np.vstack([r[k:], r[:1]]), tol)
    return np.vstack([a[:-1], b[:-1]])


def flat_rings(rings, tol, min_km2):
    """Simplified rings as flat integer lists (lon, lat in 1e-4 degrees), rings under min_km2 dropped (the largest is always kept), consecutive duplicates removed."""
    import numpy as np
    cand = []
    for r in rings:
        s = simplify_ring(r, tol)
        if len(s) < 3:
            continue
        q = np.stack([np.rint(s[:, 0] * 1e4), np.rint(np.clip(s[:, 1], -LAT_MAX, LAT_MAX) * 1e4)], axis=1).astype(np.int64)
        keep = np.ones(len(q), bool); keep[1:] = (q[1:] != q[:-1]).any(1)
        q = q[keep]
        if len(q) > 1 and (q[0] == q[-1]).all():
            q = q[:-1]
        if len(q) < 3:
            continue
        cand.append((abs(ring_signed_area_km2(q / 1e4)), q))
    if not cand:
        return []
    top = max(a for a, _ in cand)
    return [q.ravel().tolist() for a, q in cand if a >= min_km2 or a == top]


def bbox_of(rings):
    import numpy as np
    lo = np.min([r.min(0) for r in rings], axis=0); hi = np.max([r.max(0) for r in rings], axis=0)
    return [round(float(lo[0]), 4), round(float(lo[1]), 4), round(float(hi[0]), 4), round(float(hi[1]), 4)]


# ---- ids
def _iso(v):
    v = (v or '').strip()
    return v if re.fullmatch(r'[A-Z]{2}', v) else ''


def country_id(rec):
    """ISO alpha-2 of an admin-0 record: ISO_A2, else ISO_A2_EH (France, Norway ...), else the A3 table, else the A3 itself."""
    a3 = (rec.get('adm0_a3') or '').strip().upper()
    return _iso(rec.get('iso_a2')) or _iso(rec.get('iso_a2_eh')) or A3_FALLBACK.get(a3) or a3


def region_id(rec):
    v = (rec.get('iso_3166_2') or '').strip()
    if v and v != '-99' and re.fullmatch(r'[A-Z]{2}-[A-Z0-9]{1,3}', v):
        return v
    return (rec.get('adm1_code') or rec.get('name') or '').strip()


def pick_name(rec, key):
    v = (rec.get(key) or '').strip()
    return '' if v in ('-99', '') else v


# ---- the build
def load_admin0(path):
    """({id: {name, name_de, rings, a3s}}, version): countries merged by id (a record with the same code adds its rings)."""
    recs, geoms, ver = read_layer(path)
    out = {}
    for rec, rings in zip(recs, geoms):
        if not rings:
            continue
        cid = country_id(rec)
        c = out.setdefault(cid, {'name': pick_name(rec, 'name_long') or pick_name(rec, 'name'), 'name_de': pick_name(rec, 'name_de'), 'rings': [], 'a3': set()})
        c['rings'].extend(rings)
        c['a3'].add((rec.get('adm0_a3') or '').upper())
    return out, ver


def load_admin1(path, a3_to_cc):
    """({country id: {region id: {name, name_de, rings}}}, version)."""
    recs, geoms, ver = read_layer(path)
    out, orphans = {}, 0
    for rec, rings in zip(recs, geoms):
        if not rings:
            continue
        cc = a3_to_cc.get((rec.get('adm0_a3') or '').upper()) or _iso(rec.get('iso_a2'))
        if not cc:
            orphans += 1
            continue
        d = out.setdefault(cc, {})
        rid = region_id(rec)
        g = d.setdefault(rid, {'name': pick_name(rec, 'name') or rid, 'name_de': pick_name(rec, 'name_de'), 'rings': []})
        g['rings'].extend(rings)
    if orphans:
        log(f'ne-detail: {orphans} admin-1 records with no matching country skipped')
    return out, ver


def shape_doc(sid, name, name_de, cc, kind, rings, tol, min_km2):
    r = flat_rings(rings, tol, min_km2)
    if not r:
        return None
    s = {'id': sid, 'name': name, 'cc': cc, 'kind': kind, 'km2': round(rings_km2(rings), 1), 'r': r}
    if name_de and name_de != name:
        s['name_de'] = name_de
    return s


def dump(path, doc):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(doc, fh, ensure_ascii=False, separators=(',', ':'))
    return os.path.getsize(path)


def build(src, out, land=False, log=log):
    """Writes the files described in the module docstring into OUT (a folder that is empty or new). src: folder with the three zips. Returns the index document."""
    t0 = time.time()
    p0, p1, pl = (os.path.join(src, n) for n in ('ne_10m_admin_0_countries.zip', 'ne_10m_admin_1_states_provinces.zip', 'ne_10m_land.zip'))
    for p in (p0, p1) + ((pl,) if land else ()):
        if not os.path.exists(p):
            raise NEError(f'missing {p}')
    if os.path.exists(out) and os.listdir(out):
        raise NEError(f'{out} is not empty: pass a new folder')
    os.makedirs(out, exist_ok=True)
    log(f'ne-detail: start; src {src}, out {out}; sha256 {sha256_of(p0)[:8]} {sha256_of(p1)[:8]}' + (f' {sha256_of(pl)[:8]}' if land else ''))
    admin0, v0 = load_admin0(p0)
    a3_to_cc = {a3: cid for cid, c in admin0.items() for a3 in c['a3']}
    admin1, v1 = load_admin1(p1, a3_to_cc)
    log(f'ne-detail: read {len(admin0)} countries ({v0}), admin-1 of {len(admin1)} countries ({v1}) in {time.time() - t0:.1f}s')
    source = f'Natural Earth 10m admin-0 ({v0}) / admin-1 ({v1}), public domain, naturalearthdata.com'
    files, world, pip, nreg = [], [], [], 0
    for n, (cid, c) in enumerate(sorted(admin0.items()), 1):
        shapes = []
        s0 = shape_doc(cid, c['name'], c['name_de'], cid, 'country', c['rings'], TOL_DETAIL, MIN_RING_KM2['detail'])
        if s0 is None:
            continue
        shapes.append(s0)
        for rid, g in sorted(admin1.get(cid, {}).items()):
            s = shape_doc(rid, g['name'], g['name_de'], cid, 'region', g['rings'], TOL_DETAIL, MIN_RING_KM2['detail'])
            if s:
                shapes.append(s)
        doc = {'id': cid, 'name': c['name'], 'km2': s0['km2'], 'source': source, 'version': v0, 'shapes': shapes}
        if c['name_de'] and c['name_de'] != c['name']:
            doc['name_de'] = c['name_de']
        size = dump(os.path.join(out, 'countries', cid + '.json'), doc)
        files.append({'id': cid, 'name': c['name'], 'file': f'countries/{cid}.json', 'bbox': bbox_of(c['rings']), 'km2': s0['km2'], 'bytes': size, 'regions': len(shapes) - 1})
        nreg += len(shapes) - 1
        for tag, tol, lst in (('world', TOL_WORLD, world), ('pip', TOL_PIP, pip)):
            w = shape_doc(cid, c['name'], c['name_de'], cid, 'country', c['rings'], tol, MIN_RING_KM2[tag])
            if w:
                lst.append(w)
        if n % 25 == 0:
            log(f'ne-detail: {n}/{len(admin0)} countries, {nreg} regions, {time.time() - t0:.1f}s')
    wsize = dump(os.path.join(out, 'world.json'), {'source': source, 'version': v0, 'shapes': world})
    psize = dump(os.path.join(out, 'admin0_pip.json'), {'source': source, 'version': v0, 'shapes': pip})
    lsize = 0
    if land:
        recs, geoms, vl = read_layer(pl)
        rings = [r for g in geoms for r in g]
        lsize = dump(os.path.join(out, 'land.json'), {'source': f'Natural Earth 10m land ({vl}), public domain', 'version': vl,
                                                      'shapes': [{'id': 'land', 'name': 'Land', 'kind': 'land', 'r': flat_rings(rings, TOL_LAND, MIN_RING_KM2['land'])}]})
    index = {'source': source, 'version': v0, 'version_admin1': v1, 'built': _dt.datetime.now(_dt.timezone.utc).isoformat(timespec='seconds'),
             'format': 'flat: r = rings of [lon*1e4, lat*1e4, ...]; km2 spherical equal-area', 'tolerance_deg': TOL_DETAIL,
             'world': {'file': 'world.json', 'bytes': wsize, 'tolerance_deg': TOL_WORLD}, 'admin0_pip': {'file': 'admin0_pip.json', 'bytes': psize, 'tolerance_deg': TOL_PIP},
             'files': files}
    if land:
        index['land'] = {'file': 'land.json', 'bytes': lsize, 'tolerance_deg': TOL_LAND}
    dump(os.path.join(out, 'index.json'), index)
    total = sum(f['bytes'] for f in files)
    log(f'ne-detail: done: {len(files)} country files, {nreg} regions, {total} bytes (world {wsize}, pip {psize}) in {time.time() - t0:.1f}s')
    return index


def run(src, out, land=False):
    try:
        import numpy  # noqa: F401
    except ImportError as e:
        raise NEError(f'{e}. ne-detail needs numpy: pip install -r requirements-embed.txt')
    return build(src, out, land=land)


if __name__ == '__main__':
    if len(sys.argv) < 3:
        print('usage: python -m jobcrawl.map.ne_detail SRC_DIR OUT_DIR [--land]')
        sys.exit(2)
    try:
        run(sys.argv[1], sys.argv[2], land='--land' in sys.argv[3:])
    except NEError as e:
        print(f'ne-detail: {e}')
        sys.exit(2)
