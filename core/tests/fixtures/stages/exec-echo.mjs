#!/usr/bin/env node
// Test program for the exec stage adapter (stages.test.mjs; not the Atlas code). Reads JSON lines {id, input, upstream} on stdin and writes
// {id, v: {chars, words, argv, env}} per line. Flags: --hang <pidfile> writes its pid and never answers; --fail writes the value of
// JC_TEST_SECRET to stderr and exits 1; --env reports the environment variable names it received.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--hang') { writeFileSync(args[1], String(process.pid)); setInterval(() => {}, 1000); }
else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    if (args[0] === '--fail') { process.stderr.write(`cannot reach the service with token ${process.env.JC_TEST_SECRET}\n`); process.exit(1); }
    for (const line of buf.split('\n')) {
      if (!line.trim()) continue;
      const { id, input } = JSON.parse(line);
      const text = `${input.title ?? ''} ${input.excerpt ?? ''}`.trim();
      process.stdout.write(JSON.stringify({ id, v: { chars: text.length, words: text ? text.split(/\s+/).length : 0, argv: args, ...(args.includes('--env') ? { env: Object.keys(process.env).sort() } : {}) } }) + '\n');
    }
  });
}
