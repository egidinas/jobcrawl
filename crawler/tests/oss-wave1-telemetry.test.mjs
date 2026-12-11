// OSS wave-1 (T-A1 telemetry, T-A2 reconciliation, T-A3 fetch guards): offline only, fictional data, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INACTIVE_REASONS, buildTelemetryRecord, telemetryLine, inactiveReasonForOutcome, reconcileRetirement,
} from '../telemetry.mjs';
import {
  WrongSlugRedirectError, VendorLandingHostError, MarkupChangeError,
  assertNoRedirect, assertFinalHost, normalizeLocationDrift, assertWholeBoardShape,
} from '../fetch-guards.mjs';

test('T-A1: yield = net_new / found, null when found is 0 or net_new unknown', () => {
  const r = buildTelemetryRecord({ provider: 'fictional-ats', entry_name: 'Fictional Co', found: 200, parsed: 190, net_new: 50 });
  assert.equal(r.unique_yield, 0.25);
  assert.equal(r.inactive_reason, null);
  assert.equal(buildTelemetryRecord({ found: 0, parsed: 0, net_new: 0 }).unique_yield, null);
  assert.equal(buildTelemetryRecord({ found: 10, parsed: 10, net_new: null }).unique_yield, null);
});

test('T-A1: inactive_reason is a bounded enum (unknown values throw)', () => {
  for (const ok of INACTIVE_REASONS) assert.equal(buildTelemetryRecord({ inactive_reason: ok }).inactive_reason, ok);
  assert.throws(() => buildTelemetryRecord({ inactive_reason: 'went_quiet' }), TypeError);
  assert.throws(() => buildTelemetryRecord({ stop_reason: 'vanished' }), TypeError);
  assert.throws(() => buildTelemetryRecord({ found: -1 }), TypeError);
});

test('T-A1: outcome -> inactive_reason mapping', () => {
  assert.equal(inactiveReasonForOutcome({ errorStatus: 404 }), 'board_gone_404');
  assert.equal(inactiveReasonForOutcome({ errorStatus: 401 }), 'auth_required');
  assert.equal(inactiveReasonForOutcome({ errorStatus: 403 }), 'robots_or_tos_block');
  assert.equal(inactiveReasonForOutcome({ errorStatus: 429 }), 'rate_limited');
  assert.equal(inactiveReasonForOutcome({ detail: 'redirect to vendor home' }), 'redirect_wrong_slug');
  assert.equal(inactiveReasonForOutcome({ cls: 'OTHER', found: 12, parsed: 0 }), 'zero_parsed_markup_change');
  assert.equal(inactiveReasonForOutcome({ cls: 'EMPTY_OK', found: 0, parsed: 0 }), null);
  assert.equal(inactiveReasonForOutcome({ cls: 'SKIPPED' }), null);
  assert.equal(inactiveReasonForOutcome({ cls: 'OK', found: 3, parsed: 3 }), null);
});

test('T-A1: telemetry line serializes to one JSON object with the spec fields', () => {
  const line = telemetryLine({ run_id: '2026-12-11', run_started_at: '2026-12-11T08:00:00Z', provider: 'fictional-ats', board_slug: 'fictional-co', entry_name: 'Fictional Co', found: 4, parsed: 4, net_new: 1, stop_reason: 'complete' });
  const rec = JSON.parse(line);
  assert.equal(rec.provider, 'fictional-ats');
  assert.equal(rec.unique_yield, 0.25);
  assert.equal(rec.consecutive_silent_cycles, 0);
  assert.ok(!line.includes('\n'));
});

test('T-A2: anomalous drop holds retirement; normal closure and confirmed-empty pass', () => {
  assert.deepEqual(reconcileRetirement({ priorSize: 100, keptPrior: 80 }), { hold: false, reason: 'ok', retentionRatio: 0.8 });
  const suspect = reconcileRetirement({ priorSize: 100, keptPrior: 30 });
  assert.equal(suspect.hold, true); assert.equal(suspect.reason, 'suspect_drop'); assert.equal(suspect.retentionRatio, 0.3);
  const total = reconcileRetirement({ priorSize: 100, keptPrior: 0 });
  assert.equal(total.hold, true); assert.equal(total.reason, 'total_drop');
  const empty = reconcileRetirement({ priorSize: 100, keptPrior: 0, confirmedEmpty: true });
  assert.equal(empty.hold, false); assert.equal(empty.reason, 'confirmed_empty');
  const small = reconcileRetirement({ priorSize: 5, keptPrior: 0 });
  assert.equal(small.hold, false); assert.equal(small.reason, 'insufficient_baseline');
});

test('T-A3: redirect answers are rejected as wrong-slug, plain 200 passes', () => {
  assert.throws(() => assertNoRedirect({ redirected: true, status: 200 }, 'https://fictional.example/jobs'), WrongSlugRedirectError);
  assert.throws(() => assertNoRedirect({ status: 302 }, 'https://fictional.example/jobs'), /redirected answer/);
  assert.equal(assertNoRedirect({ status: 200 }, 'https://fictional.example/jobs').status, 200);
});

test('T-A3: final host must be on the allowlist (exact or subdomain suffix)', () => {
  assert.equal(assertFinalHost('https://boards.fictional.example/acme/jobs', ['boards.fictional.example']), 'boards.fictional.example');
  assert.equal(assertFinalHost('https://acme.fictional.example/jobs', ['.fictional.example']), 'acme.fictional.example');
  assert.throws(() => assertFinalHost('https://fictional.example.evil.test/jobs', ['.fictional.example']), VendorLandingHostError);
  assert.throws(() => assertFinalHost('https://marketing.vendor.test/', ['boards.fictional.example']), VendorLandingHostError);
});

test('T-A3: location drift normalizes scalar/array/nested shapes once', () => {
  assert.deepEqual(normalizeLocationDrift('Getafe'), { location: 'Getafe', locations: ['Getafe'] });
  assert.deepEqual(normalizeLocationDrift(['Getafe', ' Madrid ', 'getafe']), { location: 'Getafe · Madrid', locations: ['Getafe', 'Madrid'] });
  assert.deepEqual(normalizeLocationDrift({ city: 'Getafe', country: 'Spain' }), { location: 'Getafe, Spain', locations: ['Getafe, Spain'] });
  assert.deepEqual(normalizeLocationDrift([{ city: 'Getafe' }, 'Remote']), { location: 'Getafe · Remote', locations: ['Getafe', 'Remote'] });
  assert.deepEqual(normalizeLocationDrift(null), { location: '', locations: [] });
  assert.deepEqual(normalizeLocationDrift(42), { location: '', locations: [] });
});

test('T-A3: found-but-unparsed whole board is a markup change, empty board is fine', () => {
  assert.throws(() => assertWholeBoardShape({ found: 7, parsed: 0 }), MarkupChangeError);
  assertWholeBoardShape({ found: 0, parsed: 0 });
  assertWholeBoardShape({ found: 7, parsed: 7 });
});
