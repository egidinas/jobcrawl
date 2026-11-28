#!/usr/bin/env python3
"""Reference encoder program for jobcrawl's embed stage (exec backend; row 2B.2, docs/EMBED.md).

NOT a dependency of jobcrawl: it is an example to copy. It speaks the JSON-lines protocol on stdin/stdout, loads a sentence-transformers
model once, and answers one line per request until stdin closes.

  request   {"req": "r1", "op": "embed", "model": "...", "revision": "...", "kind": "posting"|"query"|"title", "dim": 384, "texts": ["...", ...]}
  response  {"req": "r1", "vectors": [[...], ...]}            or   {"req": "r1", "error": "why"}

Usage (see examples/embed/stages.json):
  pip install sentence-transformers
  JOBCRAWL_EMBED_MODEL=ibm-granite/granite-embedding-107m-multilingual python examples/embed/encoder.py

The model name comes from the environment so the stage's own `model` / `revision` stay the cache key; keep them in step by hand: when you change
the model here, change `revision` in the stage config, and every posting is re-embedded (and only then).
"""
import json
import os
import sys


def main():
    from sentence_transformers import SentenceTransformer  # imported here so a missing package ends the program with a clear stderr line

    name = os.environ.get("JOBCRAWL_EMBED_MODEL", "ibm-granite/granite-embedding-107m-multilingual")
    model = SentenceTransformer(name)
    print(json.dumps({"ready": True, "model": name}), flush=True)  # optional banner: lines without a matching "req" are ignored
    for line in sys.stdin:  # ends when the runner closes stdin: exit then, never linger
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        try:
            vecs = model.encode(req["texts"], normalize_embeddings=False, show_progress_bar=False, convert_to_numpy=True)
            print(json.dumps({"req": req["req"], "vectors": [[float(x) for x in v] for v in vecs]}), flush=True)
        except Exception as e:  # one bad batch must not end the program
            print(json.dumps({"req": req["req"], "error": f"{type(e).__name__}: {e}"[:500]}), flush=True)


if __name__ == "__main__":
    main()
