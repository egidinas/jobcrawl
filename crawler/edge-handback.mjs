// Edge hand-back (edge-primary preparation, OFF by default). When the edge fetch lane (madenetwork.de deploy/cloudflare/edge_fetch) reads
// a board's list successfully, the NUC need not read it in the same window. The lane publishes per tick a list of the boards it covered
// and of the remainder; with JOBCRAWL_EDGE_HANDBACK=<file> (the cycle downloads the list there, MADE_EDGE_HANDBACK=on) the crawl leaves the
// covered boards out and reads exactly the rest (every board the edge does not poll, plus the edge boards it did not reach or failed on).
// Fail-open: a missing, unreadable, unknown-format or stale list (older than maxAgeMs) leaves the crawl unchanged.
import { readFileSync } from 'node:fs';

export const HANDBACK_VERSION = 'edge_handback_v1';
export const HANDBACK_MAX_AGE_MS = 60 * 60 * 1000;

/** The covered board names of a hand-back document, or { covered: null, why } when it must not be used. */
export function coveredBoards(doc, now = Date.now(), maxAgeMs = HANDBACK_MAX_AGE_MS) {
  if (!doc || doc.v !== HANDBACK_VERSION || !Array.isArray(doc.covered)) return { covered: null, why: 'no hand-back list in the known format' };
  const at = Date.parse(doc.at);
  if (!Number.isFinite(at) || now - at > maxAgeMs) return { covered: null, why: `hand-back list is stale (${doc.at})` };
  return { covered: new Set(doc.covered), why: '' };
}

/** The boards this crawl still reads: every board but those the edge covered. Returns { keep, skipped, why }. */
export function applyHandback(boards, doc, now = Date.now(), maxAgeMs = HANDBACK_MAX_AGE_MS) {
  const { covered, why } = coveredBoards(doc, now, maxAgeMs);
  if (!covered) return { keep: boards, skipped: [], why };
  const keep = [], skipped = [];
  for (const b of boards) (covered.has(b.name) ? skipped : keep).push(b);
  return { keep, skipped, why: '' };
}

export function readHandback(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
