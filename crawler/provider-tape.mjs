// Reads one board of one provider through the shared source interface (core/run-board.mjs readBoard) from a tape, and the two checks
// every provider fixture test makes: it reads the recorded board, and an unreadable answer is an error, never an empty list as success.
import { readBoard } from '../core/run-board.mjs';
import { makeReplayer } from './tape.mjs';

/** Runs readBoard(entry) with fetch served from the tape (garbage: every answer is an HTML maintenance page). Restores fetch. */
export async function readFromTape(tape, { garbage = false, timeoutMs = 60000 } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = makeReplayer(tape, { garbage });
  try { return await readBoard({ ...tape.entry, enabled: true }, { timeoutMs }); }
  finally { globalThis.fetch = real; }
}

/** Is this read a good one: ok, at least one posting, each with a title and a url. Returns '' or the reason it is not. */
export function whyNotGood(run) {
  if (!run.ok) return `read failed: ${run.error?.cls} ${run.error?.detail}`;
  if (!run.items.length) return 'no postings';
  const bad = run.items.find((j) => !(typeof j.title === 'string' && j.title.trim()) || !(typeof j.url === 'string' && j.url.trim()));
  return bad ? `a posting lacks title or url: ${JSON.stringify(bad).slice(0, 120)}` : '';
}
