#!/usr/bin/env python3
"""Golden data for the atlas pack's board_function stage (row 2B.4; docs/ATLAS_PACK.md).

    python scripts/packs/atlas_golden.py --model <function-model.json> --feed <jobs.json> [--compare 5000] [--keep 120]
           [--out core/tests/fixtures/packs/atlas/board-function.golden.jsonl] [--all-out <file>] [--title-model <reduced model>]

The reference is the Python title model of this repo, `jobcrawl.classify.functions.assign` with no vector (the board's path for a role without
a published assignment: verdict from the title words alone, confidence capped at 59). It reads the FULL fitted model (function-model.json, the
board's file: sha256 a9812f37...), so --title-model checks that the reduced copy in the pack (data/function-title-model.json, written by
--write-title-model) gives the same verdicts.

Postings: title and company only, from a public feed (madenetwork.de site/jobs.json or site/content/jobs.json, a JSON Feed with `items`).
--compare N postings (deterministic: sorted by sha1 of the url) are scored; --keep K of them go into the committed fixture: every
category below is filled first (umlauts, gender tags, employer name in the title, a "(workday)"-style company suffix, numbers, titles
with no known word, hybrids), then the rest by the same order. --all-out writes all N for a local JS comparison (not committed).
Needs numpy. Prints a start line, one progress line per 1,000 postings and a result line.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, '..', '..')))      # repo root: the Python package jobcrawl/
import numpy as np                                                                 # noqa: E402
from jobcrawl.classify import functions as F                                       # noqa: E402

TITLE_MODEL_KEYS = ('version', 'functions_version', 'functions', 'smooth', 'hybrid', 'totals', 'words')


def items_of(path):
    with open(path, encoding='utf-8') as fh:
        d = json.load(fh)
    return d['items'] if isinstance(d, dict) else d


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True)
    ap.add_argument('--feed', required=True)
    ap.add_argument('--compare', type=int, default=5000)
    ap.add_argument('--keep', type=int, default=120)
    ap.add_argument('--out', default=os.path.join(HERE, '..', '..', 'core', 'tests', 'fixtures', 'packs', 'atlas', 'board-function.golden.jsonl'))
    ap.add_argument('--all-out', default='')
    ap.add_argument('--title-model', default='')
    ap.add_argument('--write-title-model', default='')
    a = ap.parse_args(argv)
    t0 = time.time()
    raw = open(a.model, 'rb').read()
    model = json.loads(raw)
    src_sha = hashlib.sha256(raw).hexdigest()
    if a.write_title_model:
        tm = {k: model[k] for k in TITLE_MODEL_KEYS}
        tm['source_sha256'] = src_sha
        tm['note'] = ('The title-word part of the board function model (jobcrawl.classify.functions fit): per word or word pair the number of '
                      'roles per function, the roles per function and the smoothing. The vector parts (centroids, seniority directions) are left out.')
        with open(a.write_title_model, 'w', encoding='utf-8', newline='\n') as fh:
            json.dump(tm, fh, ensure_ascii=False, separators=(',', ':'))
        print(f'[golden] wrote {a.write_title_model} from {a.model} (sha256 {src_sha})')
    items = [x for x in items_of(a.feed) if (x.get('title') or '').strip()]
    items.sort(key=lambda x: hashlib.sha1((x.get('url') or x.get('id') or x['title']).encode('utf-8')).hexdigest())
    items = items[:a.compare]
    print(f'[golden] start: model {a.model} (sha256 {src_sha[:12]}), feed {a.feed}, {len(items)} postings to score')
    rows = [(str(i), x['title'], x.get('company') or '') for i, x in enumerate(items)]
    out = {}
    for s in range(0, len(rows), 1000):
        g = rows[s:s + 1000]
        X = np.zeros((len(g), model['dim']), np.float32)
        out.update(F.assign(model, g, X, np.zeros(len(g), bool)))
        print(f'[golden] progress: {min(s + 1000, len(rows))}/{len(rows)} scored, {time.time() - t0:.1f} s')
    agree_tm = None
    if a.title_model:
        tm = json.load(open(a.title_model, encoding='utf-8'))
        full = dict(tm)
        full.update({k: model[k] for k in ('dim', 'seniority', 'seniority_shape', 'centroids')})
        X = np.zeros((len(rows), model['dim']), np.float32)
        out2 = F.assign(full, rows, X, np.zeros(len(rows), bool))
        agree_tm = sum(1 for k in out if out[k] == out2[k])
        print(f'[golden] reduced title model agrees on {agree_tm}/{len(out)}')
    recs = [{'title': r[1], 'company': r[2], 'expect': out[r[0]]} for r in rows]
    cats = {
        'umlaut': lambda r: re.search(r'[äöüßÄÖÜéèàç]', r['title']),
        'gender': lambda r: re.search(r'm/w/d|w/m/d|m/f/d|f/m/d|all genders|h/f', r['title'], re.I),
        'employer_in_title': lambda r: any(w in r['title'].lower() for w in re.findall(r'[a-zäöüß]{4,}', re.sub(r'\s*[\(\[].*$', '', r['company'].lower()))),
        'company_suffix': lambda r: re.search(r'\(', r['company']),
        'number': lambda r: re.search(r'\d{3,}', r['title']),
        'hybrid': lambda r: r['expect'][1],
        'low_conf': lambda r: r['expect'][2] < 20,
        'non_latin': lambda r: re.search(r'[^\x00-ɏ]', r['title']),
    }
    keep, seen = [], set()
    per = max(4, a.keep // (2 * len(cats)))
    for name, f in cats.items():
        n = 0
        for i, r in enumerate(recs):
            if n >= per:
                break
            if i not in seen and f(r):
                keep.append(i); seen.add(i); n += 1
    for i in range(len(recs)):
        if len(keep) >= a.keep:
            break
        if i not in seen:
            keep.append(i); seen.add(i)
    keep.sort()
    with open(a.out, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(json.dumps({'_golden': 'board_function', 'reference': 'jobcrawl.classify.functions.assign, no vector', 'model_sha256': src_sha,
                             'numpy': np.__version__, 'feed': os.path.basename(a.feed), 'scored': len(recs), 'kept': len(keep)}, ensure_ascii=False) + '\n')
        for i in keep:
            fh.write(json.dumps(recs[i], ensure_ascii=False) + '\n')
    if a.all_out:
        with open(a.all_out, 'w', encoding='utf-8', newline='\n') as fh:
            for r in recs:
                fh.write(json.dumps(r, ensure_ascii=False) + '\n')
    print(f'[golden] result: {len(recs)} scored, {len(keep)} kept in {a.out}' + (f', all in {a.all_out}' if a.all_out else '')
          + (f', reduced model agrees {agree_tm}/{len(recs)}' if agree_tm is not None else '') + f'; {time.time() - t0:.1f} s')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
