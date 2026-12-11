// Per-run crawl telemetry (oss intake 2026-12-11, T-A1/T-A2; clean-room design —
// no external code or data copied; field definitions adapted from the public
// found/unique/yield reporting model, reimplemented here).
//
// One record per (provider, board, run), appended by the crawl next to the triage
// log (logs/crawl-telemetry.jsonl). Definitions:
//   found    rows the source returned, before parsing/dedup at this layer
//   parsed   rows that became Job objects
//   net_new  jobs new to the store (first-ever sighting, globally); null when the
//            calling layer does not expose it yet (unique_yield is then null)
//   unique_yield = net_new / found  (null when found is 0 or net_new unknown)
// Yield is a cost signal, not a quality signal: a low yield means a re-read surface.

export const INACTIVE_REASONS = Object.freeze([
  'never_ran',
  'empty_board_confirmed',
  'zero_parsed_markup_change',
  'fetch_error',
  'redirect_wrong_slug',
  'auth_required',
  'rate_limited',
  'robots_or_tos_block',
  'board_clamped_repeat',
  'page_cap',
  'board_gone_404',
]);

export const STOP_REASONS = Object.freeze([
  'complete',
  'empty_page',
  'short_page',
  'repeat_page',
  'page_cap',
  'fetch_error',
  'probe_max_pages',
]);

const nonNegInt = (v, name) => {
  if (v === null || v === undefined) return null;
  if (!Number.isInteger(v) || v < 0) throw new TypeError(`telemetry: ${name} must be a non-negative integer or null, got ${v}`);
  return v;
};

/**
 * Validate and complete one telemetry record. Throws on an out-of-enum
 * inactive_reason/stop_reason so a new failure class cannot leak in silently.
 * @param {object} input
 */
export function buildTelemetryRecord(input = {}) {
  const found = nonNegInt(input.found, 'found') ?? 0;
  const parsed = nonNegInt(input.parsed, 'parsed') ?? 0;
  const netNew = nonNegInt(input.net_new, 'net_new');
  const inactive = input.inactive_reason ?? null;
  if (inactive !== null && !INACTIVE_REASONS.includes(inactive)) {
    throw new TypeError(`telemetry: inactive_reason must be one of ${INACTIVE_REASONS.join('|')} or null, got ${inactive}`);
  }
  const stop = input.stop_reason ?? 'complete';
  if (!STOP_REASONS.includes(stop)) {
    throw new TypeError(`telemetry: stop_reason must be one of ${STOP_REASONS.join('|')}, got ${stop}`);
  }
  return {
    run_id: String(input.run_id ?? ''),
    run_started_at: input.run_started_at ?? null,
    provider: String(input.provider ?? ''),
    board_slug: input.board_slug ?? null,
    entry_name: String(input.entry_name ?? ''),
    found,
    parsed,
    net_new: netNew,
    dup_within_run: nonNegInt(input.dup_within_run, 'dup_within_run'),
    dup_against_history: nonNegInt(input.dup_against_history, 'dup_against_history'),
    dropped_malformed: nonNegInt(input.dropped_malformed, 'dropped_malformed') ?? 0,
    unique_yield: netNew === null || found === 0 ? null : Math.round((netNew / found) * 1e6) / 1e6,
    requests_made: nonNegInt(input.requests_made, 'requests_made'),
    duration_ms: nonNegInt(input.duration_ms, 'duration_ms'),
    stop_reason: stop,
    truncated: input.truncated ?? null,
    inactive_reason: inactive,
    consecutive_silent_cycles: nonNegInt(input.consecutive_silent_cycles, 'consecutive_silent_cycles') ?? 0,
  };
}

/** One JSONL line for a (validated or raw) telemetry record. */
export function telemetryLine(record) {
  return JSON.stringify(buildTelemetryRecord(record));
}

/**
 * Map a board outcome (triage/lifecycle shaped) onto the bounded enum.
 * Returns null for a healthy or confirmed-empty board. SKIPPED (breaker) is not
 * a board failure and maps to null.
 * @param {{cls?:string, code?:string, detail?:string, errorStatus?:number, found?:number, parsed?:number, emptyOk?:boolean, capped?:boolean}} o
 */
export function inactiveReasonForOutcome(o = {}) {
  const status = Number(o.errorStatus);
  if (status === 404) return 'board_gone_404';
  if (status === 401) return 'auth_required';
  if (status === 403) return 'robots_or_tos_block';
  if (status === 429) return 'rate_limited';
  const text = `${o.code ?? ''} ${o.detail ?? ''}`;
  if (/redirect/i.test(text)) return 'redirect_wrong_slug';
  if (/markup|parse/i.test(text) && (o.found ?? 0) > 0 && (o.parsed ?? 0) === 0) return 'zero_parsed_markup_change';
  if (o.capped) return 'page_cap';
  if ((o.found ?? 0) > 0 && (o.parsed ?? 0) === 0 && o.cls && o.cls !== 'EMPTY_OK') return 'zero_parsed_markup_change';
  if (o.cls === 'EMPTY_OK' || o.emptyOk) return null; // confirmed empty is a healthy answer
  if (o.cls === 'SKIPPED' || o.cls === 'OK' || o.cls === 'SUSPECT_DROP') return null;
  if (o.cls) return 'fetch_error';
  return null;
}

/**
 * T-A2 count reconciliation, pure: may this cycle's absences be counted as misses
 * toward retirement? Thresholds mirror lifecycle.mjs's existing suspect-drop test
 * (baseline > 5 urls, kept < 50%) so wiring it in changes no verdicts, only makes
 * the hold explicit and reusable. A confirmed-empty answer always closes normally.
 * @param {{priorSize:number, keptPrior:number, confirmedEmpty?:boolean}} o
 * @returns {{hold:boolean, reason:string, retentionRatio:number|null}}
 */
export function reconcileRetirement({ priorSize = 0, keptPrior = 0, confirmedEmpty = false } = {}) {
  const prior = Number(priorSize) || 0;
  const kept = Number(keptPrior) || 0;
  const retentionRatio = prior > 0 ? Math.round((kept / prior) * 1e6) / 1e6 : null;
  if (confirmedEmpty) return { hold: false, reason: 'confirmed_empty', retentionRatio };
  if (prior <= 5) return { hold: false, reason: 'insufficient_baseline', retentionRatio };
  if (kept < 0.5 * prior) {
    return { hold: true, reason: kept === 0 ? 'total_drop' : 'suspect_drop', retentionRatio };
  }
  return { hold: false, reason: 'ok', retentionRatio };
}
