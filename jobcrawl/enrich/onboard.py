"""Facts about new employers, as part of every crawl: finds the website of each employer with open postings and runs employer_meta for those not read yet.

    python -m jobcrawl.enrich.onboard --data <crawl data dir> --companies crawler/companies.json [--out <data>/employer-meta.json] [--limit 150]

employer_meta.py existed, but nothing called it after a new employer was added. The website comes from the catalogue, else from what the
employer's postings declare (declared.py: hiringOrganization), else from its own career address when the employer's name is in the domain.
"""
import argparse
import collections as C
import gzip
import json
import os
import re
import sys
import urllib.parse as up

from . import employer_meta

HOSTED = re.compile(r'greenhouse|lever\.co|ashby|smartrecruiters|workday|personio|softgarden|recruitee|teamtailor|bamboohr|avature|successfactors|icims|taleo|oraclecloud|eightfold'
                    r'|workable|join\.com|onlyfy|reachmee|europa\.eu|linkedin|facebook|github|google|notion|csod|varbi|jobylon|dayforce|ultipro|umantis|jobs\.ch|indeed|stepstone')
PLAIN = str.maketrans({'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'ß': 'ss', 'é': 'e', 'å': 'a', 'ø': 'o'})


def plain(s):
    return re.sub(r'[^a-z0-9]', '', str(s or '').lower().translate(PLAIN))


def base(url):
    host = up.urlparse(url if '//' in str(url) else '//' + str(url)).netloc.lower().split(':')[0].removeprefix('www.')
    p = host.split('.')
    if len(p) < 2:
        return ''
    return '.'.join(p[-3:] if len(p) > 2 and p[-2] in ('co', 'com', 'org', 'ac', 'gov', 'net') and len(p[-1]) == 2 else p[-2:])


def belongs(name, domain):
    """Is the employer's name in the domain? A hosting company or a job board is not the employer's website."""
    a, b = plain(name), plain(domain.split('.')[0])
    initials = ''.join(w[0] for w in re.findall(r'[A-Za-z]+', str(name).lower()))
    return len(b) >= 3 and not HOSTED.search(domain) and (b in a or a[:5] == b[:5] or b == initials)


def websites(names, declared, known):
    """name -> website domain. names: name -> addresses of its postings and career page; declared: posting address -> website it declares."""
    out = {}
    for name, urls in names.items():
        if known.get(name):
            out[name] = base(known[name])
            continue
        votes = C.Counter()
        for u in urls:
            if declared.get(u) and not HOSTED.search(declared[u]):
                votes[base(declared[u])] += 3
            if belongs(name, base(u)):
                votes[base(u)] += 1
        votes.pop('', None)
        good = [d for d, _ in votes.most_common() if belongs(name, d)]
        if good:
            out[name] = good[0]
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--data')
    ap.add_argument('--companies', default='crawler/companies.json')
    ap.add_argument('--out')
    ap.add_argument('--limit', type=int, default=150, help='employers read in one run; the rest follows in the next cycles')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args(argv)
    if not a.data:
        ap.print_help()
        return 0
    names = C.defaultdict(list)
    with open(os.path.join(a.data, 'scan-history.tsv'), encoding='utf-8', errors='ignore') as g:
        for line in g:
            x = line.rstrip('\n').split('\t')
            if len(x) > 6 and x[6] == 'open' and len(names[x[1]]) < 40:
                names[x[1]].append(x[0])
    known = {}
    for c in json.load(open(a.companies, encoding='utf-8')).get('tracked_companies', []):
        if c.get('name') in names:
            known[c['name']] = c.get('website') or c.get('domain')
            if c.get('careers_url'):
                names[c['name']].append(c['careers_url'])
    declared, f = {}, os.path.join(a.data, 'declared', 'declared.jsonl.gz')
    if os.path.exists(f):
        with gzip.open(f, 'rt', encoding='utf-8') as g:
            for line in g:
                if '"_org_site"' in line:
                    r = json.loads(line)
                    declared[r['url']] = r['value']
    sites = websites(names, declared, known)
    out = a.out or os.path.join(a.data, 'employer-meta.json')
    db = json.load(open(out, encoding='utf-8')) if os.path.exists(out) else {'fetched': {}}
    new = [n for n in names if employer_meta.norm_name(n) not in db['fetched'] and n in sites]
    print(f'{len(names)} employers with open postings, {len(sites)} with a website, {len(new)} not read yet, {len(names) - len(sites)} without a website', flush=True)
    if a.dry_run or not new:
        return 0
    reg = os.path.join(a.data, 'employers-new.jsonl')
    with open(reg, 'w', encoding='utf-8') as g:
        for n in new[:a.limit]:
            g.write(json.dumps({'name': n, 'domain': sites[n], 'hiring': True}, ensure_ascii=False) + '\n')
    employer_meta.harvest(reg, out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
