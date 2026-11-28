// The `extract` stage (row 2B.3; docs/LLM_HOOKS.md): structured fields from a posting's text by a model, kept ONLY where a verbatim evidence
// span proves them.
//
//   { "use": "extract", "options": { "model": "qwen2.5-7b-instruct", "revision": "q4_k_m",
//       "llm": { "url": "http://127.0.0.1:8091", "timeoutMs": 60000, "maxTokens": 800 },
//       "budget": { "global": { "callsPerDay": 500, "tokensPerDay": 1000000 }, "perBoard": { "callsPerDay": 50, "tokensPerDay": 100000 } },
//       "mode": "auto" } }
//
// Per posting: the text (description, else excerpt; title on top) is cleaned (core/ai/untrusted.mjs: hidden elements when it is still HTML,
// invisible characters always) and sent as ONE delimited untrusted document with the data rule, no tools, a JSON schema. The answer is then
// checked deterministically (groundExtraction):
//   * every value needs `evidence`: a span of 3..300 characters that occurs EXACTLY (after whitespace normalisation) in the cleaned text the
//     model saw. Hidden text was removed before, so it cannot serve as evidence.
//   * the value must be tied to its span: strings (skills, requirements, benefits, languages) occur in the span (case-insensitive); numbers
//     (experience years, salary min/max) occur in it as digits ("60k" counts for 60000); enums (remote, employment type) need a keyword of
//     their value in the span; a salary currency or period must be in the span or it is dropped.
//   * anything else is dropped. Only the field name and the reason are kept for dropped values (never the model's text).
// Degrade: no endpoint, budget spent, endpoint down, replay miss, bad answer -> { skip: 'llm-degraded: <why>' }. A skipped row is not a cache
// hit (runner.mjs reads only ok rows), so the next stream pass or `--all` tries again; the reason is in the row and in llm_audit. The stage
// never fails a posting because of the model, so the runner's exit code does not change.
// Ledger: the store file (ctx.storeFile, given by the runner) unless options.ledger names another file; ':memory:' stores get a memory ledger.
// Options in the cache key: model@revision (the stage's model), the version, the field list, maxChars, the prompt version (EXTRACT_VERSION).
import { createHash } from 'node:crypto';
import { StageError } from '../contract.mjs';
import { createLlmClient, llmConfig } from '../../ai/llm.mjs';
import { callHook, MODES } from '../../ai/hook.mjs';
import { MemoryLedger, openLedger, scopesFor, budgetOf } from '../../ai/ledger.mjs';
import { promptText, untrustedBlock, DATA_RULE, normWs, cleanText } from '../../ai/untrusted.mjs';

export const EXTRACT_VERSION = '1';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,79}$/;
const REV_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const ev = { evidence: { type: 'string' } };
const item = (value) => ({ type: 'object', required: ['value', 'evidence'], properties: { value, ...ev } });
export const FIELDS = Object.freeze({
  remote: { kind: 'enum', values: ['remote', 'hybrid', 'onsite'], schema: item({ type: 'string', enum: ['remote', 'hybrid', 'onsite'] }) },
  employment_type: { kind: 'enum', values: ['full_time', 'part_time', 'contract', 'temporary', 'internship', 'apprenticeship'], schema: item({ type: 'string', enum: ['full_time', 'part_time', 'contract', 'temporary', 'internship', 'apprenticeship'] }) },
  experience_years: { kind: 'years', schema: item({ type: 'integer', minimum: 0 }) },
  salary: { kind: 'salary', schema: item({ type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' }, currency: { type: 'string' }, period: { type: 'string', enum: ['year', 'month', 'week', 'day', 'hour'] } } }) },
  skills: { kind: 'list', schema: { type: 'array', items: item({ type: 'string' }) } },
  requirements: { kind: 'list', schema: { type: 'array', items: item({ type: 'string' }) } },
  benefits: { kind: 'list', schema: { type: 'array', items: item({ type: 'string' }) } },
  languages: { kind: 'list', schema: { type: 'array', items: item({ type: 'string' }) } },
});
const ENUM_WORDS = {
  remote: /\b(?:remote|fully[- ]remote|work from (?:home|anywhere)|home[- ]?office|telearbeit|mobil(?:es)? arbeiten|distributed|anywhere)\b/i,
  hybrid: /\b(?:hybrid|remote|home[- ]?office|mobil(?:es)? arbeiten|days? (?:in|at) (?:the )?office|teilweise)\b/i,
  onsite: /\b(?:on[- ]?site|in[- ]office|office[- ]based|vor ort|präsenz|in person|am standort)\b/i,
  full_time: /\b(?:full[- ]?time|vollzeit|permanent|unbefristet|40 ?h|38[.,]?5 ?h)\b/i,
  part_time: /\b(?:part[- ]?time|teilzeit|\d{1,2} ?(?:h|hours|stunden)(?: per| pro| a)? ?(?:week|woche))\b/i,
  contract: /\b(?:contract(?:or)?|freelance|freiberuf\w*|befristet|fixed[- ]term)\b/i,
  temporary: /\b(?:temporary|temp|befristet|fixed[- ]term|aushilfe|seasonal|saison\w*)\b/i,
  internship: /\b(?:intern(?:ship)?|praktik\w*|werkstudent\w*|working student)\b/i,
  apprenticeship: /\b(?:apprentice(?:ship)?|ausbildung|azubi|dual(?:es)? studium)\b/i,
};
const PERIOD_WORDS = {
  year: /\b(?:per (?:year|annum)|a year|yearly|annual(?:ly)?|p\.?\s?a\.?|pro jahr|jährlich|jahresgehalt|brutto(?:jahres)?gehalt|\/\s?(?:year|yr|jahr))\b/i,
  month: /\b(?:per month|a month|monthly|monatlich|pro monat|monatsgehalt|\/\s?(?:month|mo|monat))\b/i,
  week: /\b(?:per week|a week|weekly|wöchentlich|pro woche|\/\s?(?:week|wk|woche))\b/i,
  day: /\b(?:per day|a day|daily|day rate|täglich|pro tag|tagessatz|\/\s?(?:day|tag))\b/i,
  hour: /\b(?:per hour|an hour|hourly|stündlich|pro stunde|stundenlohn|\/\s?(?:hour|hr|h|std))\b/i,
};
const CURRENCY = { EUR: /€|\beur(?:o|os)?\b/i, USD: /\$|\busd\b|\bdollars?\b/i, GBP: /£|\bgbp\b|\bpounds?\b/i, CHF: /\bchf\b|\bfr\.\s/i, SEK: /\bsek\b|\bkr\b/i, DKK: /\bdkk\b|\bkr\b/i, NOK: /\bnok\b|\bkr\b/i, SGD: /\bsgd\b|\bs\$/i, AED: /\baed\b|\bdirhams?\b/i, JPY: /¥|\bjpy\b|\byen\b/i, PLN: /\bpln\b|\bzł/i };

export const SYSTEM = `You extract facts about one job posting. ${DATA_RULE}
Return only fields the posting states. Every value needs "evidence": a short span (3 to 300 characters) copied EXACTLY, character for character, from the posting, that states the value. Leave a field out rather than guess.
Fields: remote (remote|hybrid|onsite), employment_type (full_time|part_time|contract|temporary|internship|apprenticeship), experience_years (minimum years as an integer), salary ({min,max,currency as ISO code,period}), skills, requirements, benefits, languages (lists of {value, evidence}; each value must appear inside its evidence).`;

/** Digits of a number as they may appear in text: 60000 -> ["60000", "60k"]; 4.5 -> ["4.5", "4,5"]. */
function numberForms(n) {
  if (!Number.isFinite(n)) return [];
  const forms = new Set([String(n)]);
  if (!Number.isInteger(n)) forms.add(String(n).replace('.', ','));
  if (Number.isInteger(n) && n >= 1000 && n % 1000 === 0) forms.add(`${n / 1000}k`);
  if (Number.isInteger(n) && n >= 1000 && n % 100 === 0) forms.add(`${(n / 1000).toString().replace('.', ',')}k`).add(`${n / 1000}k`);
  return [...forms];
}
const digitsOnly = (s) => s.replace(/(?<=\d)[.,'   ](?=\d{3}\b)/g, '');   // 60.000 / 60,000 / 60 000 -> 60000
function numberInSpan(n, span) {
  const s = digitsOnly(span).toLowerCase().replace(/\s+k\b/g, 'k');
  return numberForms(n).some((f) => new RegExp(`(?<![\\d.,])${f.replace(/[.]/g, '\\.')}(?![\\d])`, 'i').test(s));
}

/**
 * Checks a model answer against the cleaned source text. Returns { fields, dropped: [{ field, reason }], kept }.
 * fields: { name: { value, evidence, span: [start, end] } | [{ value, evidence, span }] } with spans into normWs(source).
 */
export function groundExtraction(answer, source, { fields = Object.keys(FIELDS), maxList = 30 } = {}) {
  const src = normWs(cleanText(source));
  const out = {}, dropped = [];
  let kept = 0;
  const locate = (e) => {
    if (typeof e !== 'string') return { why: 'no evidence' };
    const span = normWs(cleanText(e));
    if (span.length < 3) return { why: 'evidence shorter than 3 characters' };
    if (span.length > 300) return { why: 'evidence longer than 300 characters' };
    const at = src.indexOf(span);
    if (at < 0) return { why: 'evidence not found verbatim in the posting text' };
    return { span, at: [at, at + span.length] };
  };
  const one = (name, spec, x) => {
    if (!x || typeof x !== 'object') return { why: 'not an object' };
    const loc = locate(x.evidence);
    if (loc.why) return loc;
    const span = loc.span;
    let value = x.value;
    if (spec.kind === 'enum') {
      if (!spec.values.includes(value)) return { why: 'value not allowed' };
      if (!ENUM_WORDS[value]?.test(span)) return { why: 'value not stated in its evidence' };
    } else if (spec.kind === 'years') {
      if (!Number.isInteger(value) || value < 0 || value > 50) return { why: 'value not a whole number of years 0..50' };
      if (!numberInSpan(value, span) || !/\b(?:years?|yrs?|jahre?n?|ans?|år|anni|años)\b/i.test(span)) return { why: 'value not stated in its evidence' };
    } else if (spec.kind === 'salary') {
      if (!value || typeof value !== 'object') return { why: 'value not an object' };
      const v = {};
      for (const k of ['min', 'max']) if (value[k] != null) { if (!(Number.isFinite(value[k]) && value[k] > 0) || !numberInSpan(value[k], span)) return { why: `salary ${k} not stated in its evidence` }; v[k] = value[k]; }
      if (v.min == null && v.max == null) return { why: 'salary without a number' };
      if (v.min != null && v.max != null && v.min > v.max) return { why: 'salary min above max' };
      if (value.currency != null) {
        const cur = String(value.currency).trim().toUpperCase();
        if (/^[A-Z]{3}$/.test(cur) && (CURRENCY[cur]?.test(span) || new RegExp(`\\b${cur}\\b`, 'i').test(span))) v.currency = cur;
        else dropped.push({ field: `${name}.currency`, reason: 'currency not an ISO code stated in the evidence' });
      }
      if (value.period != null) {
        if (PERIOD_WORDS[value.period]?.test(span)) v.period = value.period;
        else dropped.push({ field: `${name}.period`, reason: 'period not stated in the evidence' });
      }
      value = v;
    } else {
      if (typeof value !== 'string') return { why: 'value not a string' };
      const val = normWs(cleanText(value));
      if (val.length < 2 || val.length > 200) return { why: 'value length outside 2..200' };
      if (!span.toLowerCase().includes(val.toLowerCase())) return { why: 'value not inside its evidence' };
      value = val;
    }
    return { ok: { value, evidence: span, span: loc.at } };
  };
  for (const name of fields) {
    const spec = FIELDS[name];
    const x = answer?.[name];
    if (x == null) continue;
    if (spec.kind === 'list') {
      if (!Array.isArray(x)) { dropped.push({ field: name, reason: 'not a list' }); continue; }
      const seen = new Set(), list = [];
      for (const [i, el] of x.slice(0, maxList * 2).entries()) {
        const r = one(name, spec, el);
        if (r.why) { dropped.push({ field: `${name}[${i}]`, reason: r.why }); continue; }
        const k = r.ok.value.toLowerCase();
        if (seen.has(k) || list.length >= maxList) continue;
        seen.add(k); list.push(r.ok); kept++;
      }
      if (list.length) out[name] = list;
    } else {
      const r = one(name, spec, x);
      if (r.why) dropped.push({ field: name, reason: r.why });
      else { out[name] = r.ok; kept++; }
    }
  }
  return { fields: out, dropped, kept };
}

/** The text sent for one posting: title, then description (or the excerpt), cleaned and capped. */
export function postingText(input, maxChars) {
  const body = promptText(input?.description || input?.excerpt || '', maxChars);
  const title = promptText(input?.title ?? '', 300);
  return [title, body].filter(Boolean).join('\n\n').slice(0, maxChars);
}

export default function extractStage(o = {}, { clientFactory = null, ledgerFactory = null } = {}) {
  const bad = (m) => { throw new StageError(`extract: ${m}`); };
  if (!NAME_RE.test(String(o.model ?? ''))) bad('"model" is required (the model id for provenance and the cache key, e.g. qwen2.5-7b-instruct)');
  if (!REV_RE.test(String(o.revision ?? ''))) bad('"revision" is required (model revision or quantisation): it is part of the cache key');
  const mode = o.mode ?? 'auto';
  if (!MODES.includes(mode)) bad(`mode must be one of ${MODES.join(', ')}`);
  const fields = o.fields ?? Object.keys(FIELDS);
  if (!Array.isArray(fields) || !fields.length || fields.some((f) => !FIELDS[f])) bad(`fields must be a non-empty list of ${Object.keys(FIELDS).join(', ')}`);
  const maxChars = Number.isInteger(o.maxChars) && o.maxChars >= 200 && o.maxChars <= 100000 ? o.maxChars : 6000;
  let llm = null;
  if (o.llm != null || clientFactory) {
    try { llm = o.llm ? llmConfig({ model: o.model, ...o.llm }) : null; } catch (e) { bad(e.message); }
  }
  const budget = budgetOf(o.budget);
  const batch = Number.isInteger(o.batch) && o.batch > 0 && o.batch <= 64 ? o.batch : 4;
  const perCall = llm?.timeoutMs ?? 60000;
  // a slow endpoint must never get the worker killed: the stage timeout covers every call of a batch (+ margin); the circuit (llm.mjs)
  // makes the calls after an endpoint-down fail fast
  const timeoutMs = Math.min(3600000, o.timeoutMs ?? batch * (perCall + 2000) + 10000);
  const schema = { type: 'object', properties: Object.fromEntries(fields.map((f) => [f, FIELDS[f].schema])) };
  const cfgHash = createHash('sha256').update(JSON.stringify({ fields: [...fields].sort(), maxChars, p: EXTRACT_VERSION })).digest('hex').slice(0, 8);
  const id = o.id ?? 'extract';
  const ref = `${o.model}@${o.revision}`;

  let client = null, ledger = null, ledgerKey = null;
  const getClient = () => (client ??= clientFactory ? clientFactory() : (llm ? createLlmClient(llm) : null));
  const getLedger = async (ctx) => {
    const file = o.ledger ?? (ctx?.storeFile && ctx.storeFile !== ':memory:' ? ctx.storeFile : null);
    if (ledger && ledgerKey === file) return ledger;
    ledger?.close?.();
    ledgerKey = file;
    ledger = ledgerFactory ? ledgerFactory(file) : (file ? await openLedger(file) : new MemoryLedger());
    return ledger;
  };

  return {
    id, version: `${o.version ?? '1'}-${cfgHash}`, description: `${ref} fields ${fields.join(',')} (evidence-checked)`,
    inputs: ['title', 'description', 'excerpt'], deps: [], model: ref, basis: `model:${ref}`, textOutput: true, timeoutMs, batch,
    output: { type: 'object', required: ['fields', 'model', 'source'], properties: { fields: { type: 'object' }, model: { type: 'string' }, source: { type: 'string' }, dropped: { type: 'array' } } },
    async run(items, ctx) {
      const led = await getLedger(ctx);
      const out = [];
      for (const it of items) {
        const text = postingText(it.input, maxChars);
        if (!text || text.length < 20) { out.push({ skip: 'no posting text to extract from' }); continue; }
        const block = untrustedBlock(text, { kind: 'posting' });
        const board = led.boardOf?.(it.id) ?? null;
        const r = await callHook({ hook: 'extract', version: `${EXTRACT_VERSION}-${cfgHash}`, client: mode === 'replay' || mode === 'off' ? null : getClient(), model: ref, ledger: led, mode,
          system: SYSTEM, user: block.text, docs: [text], schema, check: { type: 'object' }, maxTokens: llm?.maxTokens ?? 800, scopes: scopesFor(budget, board), postingId: it.id, board });
        if (!r.ok) { out.push({ skip: `llm-degraded: ${r.degraded}`, transient: true }); continue; }
        const g = groundExtraction(r.json, text, { fields });
        const verdict = { kept: g.kept, dropped: g.dropped.length };
        if (r.source === 'live' || JSON.stringify(r.recordedVerdict) !== JSON.stringify(verdict)) led.setVerdict(r.reqHash, verdict);
        out.push({ v: { fields: g.fields, model: ref, source: r.source, dropped: g.dropped }, evidence: { req_hash: r.reqHash } });
      }
      return out;
    },
    close() { ledger?.close?.(); ledger = null; client = null; },
  };
}
