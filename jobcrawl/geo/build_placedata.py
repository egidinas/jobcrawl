"""Builds the two placement tables shipped with the geo package from public downloads (run once per source release; the outputs are committed):

    python -I -m jobcrawl.geo.build_placedata --dl DIR

DIR holds the downloads (read as untrusted data; only the columns below are taken):
  NUTS_AT_2024.csv, NUTS_AT_2021.csv, NUTS_LB_2024_4326.geojson, NUTS_LB_2021_4326.geojson
      Eurostat / GISCO NUTS code lists and label points (https://gisco-services.ec.europa.eu/distribution/v2/nuts/).
      Source: Eurostat, (c) EuroGeographics for the administrative boundaries; reuse with acknowledgement.
  DE.zip, AT.zip, CH.zip
      GeoNames postal codes (https://download.geonames.org/export/zip/), CC BY 4.0, credit "GeoNames (geonames.org)".
  cities1000.zip
      GeoNames cities with 1,000+ inhabitants (https://download.geonames.org/export/dump/cities1000.zip), CC BY 4.0.

Writes jobcrawl/geo/nuts.tsv.gz (code, level, name, lat, lon, version: every NUTS 2024 code, plus the NUTS 2021 codes that 2024 dropped, as
EURES still sends some), jobcrawl/geo/postcodes.tsv.gz (cc, postcode, place, admin1, lat, lon) and jobcrawl/geo/cities.tsv.gz (folded name, cc,
lat, lon, population: every place of 1,000+ in Europe, 5,000+ elsewhere; its name and ASCII name, plus alternate names of places of 100,000+), the
fallback gazetteer of jobcrawl.map.placement for towns the board's own gazetteer does not know.
"""
import argparse
import csv
import gzip
import io
import json
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))


def nuts_rows(dl):
    out = {}
    for ver in ('2024', '2021'):
        names = {}
        with open(os.path.join(dl, f'NUTS_AT_{ver}.csv'), encoding='utf-8-sig', newline='') as fh:
            for r in csv.DictReader(fh):
                names[r['NUTS_ID']] = r['NAME_LATN']
        with open(os.path.join(dl, f'NUTS_LB_{ver}_4326.geojson'), encoding='utf-8') as fh:
            feats = json.load(fh)['features']
        for f in feats:
            p = f['properties']
            code = str(p['NUTS_ID'])
            if code in out or not code[:2].isalpha():
                continue
            lon, lat = f['geometry']['coordinates'][:2]
            out[code] = (code, int(p['LEVL_CODE']), (names.get(code) or p.get('NAME_LATN') or '').replace('\t', ' '), round(float(lat), 5), round(float(lon), 5), ver)
    return sorted(out.values())


def postcode_rows(dl):
    rows = []
    for cc in ('DE', 'AT', 'CH'):
        path = os.path.join(dl, f'{cc}.zip')
        if not os.path.exists(path):
            continue
        with zipfile.ZipFile(path) as z, z.open(f'{cc}.txt') as fh:
            for line in io.TextIOWrapper(fh, encoding='utf-8'):
                c = line.rstrip('\n').split('\t')
                if len(c) < 11 or not c[9] or not c[10]:
                    continue
                rows.append((c[0], c[1], c[2].replace('\t', ' '), c[3], round(float(c[9]), 4), round(float(c[10]), 4)))
    return rows


EUROPE = set('AD AL AT BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GI GR HR HU IE IM IS IT LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK'.split())


def city_rows(dl):
    path = os.path.join(dl, 'cities1000.zip')
    if not os.path.exists(path):
        return []
    import sys
    sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))
    from jobcrawl.geo.geo import _norm
    rows = set()
    with zipfile.ZipFile(path) as z, z.open('cities1000.txt') as fh:
        for line in io.TextIOWrapper(fh, encoding='utf-8'):
            c = line.rstrip('\n').split('\t')
            if len(c) < 15:
                continue
            pop, cc = int(c[14] or 0), c[8]
            if pop < (1000 if cc in EUROPE else 5000):
                continue
            names = {c[1], c[2]} | ({x for x in c[3].split(',') if len(x) >= 4} if pop >= 100000 else set())
            for nm in names:
                k = _norm(nm)
                if len(k) >= 3:
                    rows.add((k, cc, round(float(c[4]), 4), round(float(c[5]), 4), pop))
    return sorted(rows)


def write(path, header, rows):
    with gzip.open(path, 'wt', encoding='utf-8', newline='') as fh:
        fh.write('\t'.join(header) + '\n')
        for r in rows:
            fh.write('\t'.join(str(x) for x in r) + '\n')


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--dl', required=True)
    ap.add_argument('--out', default=HERE)
    a = ap.parse_args(argv)
    n = nuts_rows(a.dl)
    write(os.path.join(a.out, 'nuts.tsv.gz'), ['code', 'level', 'name', 'lat', 'lon', 'version'], n)
    p = postcode_rows(a.dl)
    write(os.path.join(a.out, 'postcodes.tsv.gz'), ['cc', 'postcode', 'place', 'admin1', 'lat', 'lon'], p)
    c = city_rows(a.dl)
    if c:
        write(os.path.join(a.out, 'cities.tsv.gz'), ['key', 'cc', 'lat', 'lon', 'pop'], c)
    print(f'nuts: {len(n)} codes; postcodes: {len(p)} rows; cities: {len(c)} names -> {a.out}')


if __name__ == '__main__':
    main()
