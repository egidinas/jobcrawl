// A persistent JSON-lines program for the tests (row 2B.2). Reads one request per line, answers one line per request:
//   {"req", "op": "embed", "texts": [...], "dim"}            -> {"req", "vectors": [[...]]}   (bag-of-words hash vectors)
//   {"req", "items": [{id, input, upstream}]}                 -> {"req", "results": [{id, v}]}  (generic persistent exec stage)
// Test switches through the environment: FAKE_LOG (a file: one line per start and per request), FAKE_CRASH_FILE (a text containing CRASHME
// exits the program once, while the file does not exist yet), a text containing HANGME never answers, FAKE_SECRET (echoed on stderr at a crash).
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fakeVector } from './fake-encoder-lib.mjs';

const log = (s) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${s}\n`); };
log(`start ${process.pid}`);
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const q = JSON.parse(line);
  const texts = q.op === 'embed' ? q.texts : q.items.map((i) => JSON.stringify(i.input));
  log(`req ${q.req} n=${texts.length}`);
  if (texts.some((t) => String(t).includes('HANGME'))) return;
  if (texts.some((t) => String(t).includes('CRASHME')) && process.env.FAKE_CRASH_FILE && !existsSync(process.env.FAKE_CRASH_FILE)) {
    writeFileSync(process.env.FAKE_CRASH_FILE, 'x');
    process.stderr.write(`crashing; token ${process.env.FAKE_SECRET ?? ''}\n`);
    process.exit(7);
  }
  if (q.op === 'embed') {
    if (process.env.FAKE_BAD_DIM) { process.stdout.write(`${JSON.stringify({ req: q.req, vectors: texts.map(() => [1, 2, 3]) })}\n`); return; }
    process.stdout.write(`${JSON.stringify({ req: q.req, vectors: texts.map((t) => Array.from(fakeVector(t, q.dim ?? 64))) })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ req: q.req, results: q.items.map((i) => ({ id: i.id, v: { n: String(i.input.title ?? '').length, pid: process.pid } })) })}\n`);
  }
});
rl.on('close', () => { log('eof'); process.exit(0); });
