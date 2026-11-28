// One guarded model call for a hook (row 2B.3; docs/LLM_HOOKS.md). Every hook (propose-config, extract) goes through callHook:
//
//   1. the request is hashed: lr1_ + sha256(hook, hook version, model ref, system prompt, the cleaned untrusted document(s), schema, max tokens)
//   2. a recorded verdict for that hash is used as is (modes auto and replay): no network, no budget
//   3. mode replay and nothing recorded -> degrade 'replay-miss' (the client is never called); mode off -> degrade 'off'
//   4. the budget is reserved (global + board scope, one committed transaction) -> refused: degrade 'budget: ...'
//   5. the client is called -> failure: degrade with its class (endpoint-down, refused, bad-response, http-error, auth-missing); the call stays
//      counted, its tokens go back to 0
//   6. the response is recorded (llm_verdicts) and returned; the caller runs its deterministic checks and records their verdict (setVerdict)
// Every outcome writes one audit row. A degrade never throws: the caller takes its deterministic path and keeps the reason.
//
// Modes: auto (default: recorded first, else live, recorded after), replay (recorded only; for tests and reproducible re-runs), live (always
// call, overwrite the record), off (no model).
import { createHash } from 'node:crypto';
import { canonical } from '../stages/contract.mjs';
import { estimateTokens } from './llm.mjs';

export const MODES = Object.freeze(['auto', 'replay', 'live', 'off']);

export function requestHash({ hook, version, model, system, docs, schema, maxTokens }) {
  return `lr1_${createHash('sha256').update(canonical({ hook, v: String(version), model, system, docs, schema: schema ?? null, maxTokens })).digest('hex')}`;
}

/**
 * opts: { hook, version, client (null: no model configured), ledger, mode, system, user (the prompt text holding the delimited docs),
 *         docs (the cleaned untrusted text(s), for the hash), schema (sent), check (validated here; default schema), maxTokens, scopes (ledger.mjs scopesFor), postingId, board, log }
 * -> { ok: true, json, source: 'recorded' | 'live', reqHash, usage?, recordedVerdict? } | { ok: false, degraded: reason, outcome, reqHash }
 */
export async function callHook(o) {
  const { hook, version, client, ledger, mode = 'auto', system, user, docs, schema, scopes = [], postingId = null, board = null, log = () => {} } = o;
  if (!MODES.includes(mode)) throw new TypeError(`llm mode must be one of ${MODES.join(', ')}`);
  const model = o.model ?? client?.ref ?? 'none';   // the caller's model ref (a stage's model@revision) names the request, so replays without a client match
  const maxTokens = o.maxTokens ?? client?.config?.maxTokens ?? 800;
  const reqHash = requestHash({ hook, version, model, system, docs, schema, maxTokens });
  const scope = scopes.map((s) => s.scope).join(',');
  const degrade = (outcome, reason, extra = {}) => {
    ledger?.audit({ hook, model, req_hash: reqHash, scope, outcome, reason, ...extra });
    log(`[llm] ${hook}: degraded (${outcome}): ${reason}`);
    return { ok: false, degraded: reason, outcome, reqHash };
  };
  if (mode === 'off') return degrade('off', 'llm mode off');
  if (mode !== 'live' && ledger) {
    const rec = ledger.getVerdict(reqHash);
    if (rec) {
      ledger.audit({ hook, model, req_hash: reqHash, scope, outcome: 'recorded', tokens: 0, ms: 0 });
      return { ok: true, json: rec.response, source: 'recorded', reqHash, usage: rec.usage ?? null, recordedVerdict: rec.verdict ?? null };
    }
  }
  if (mode === 'replay') return degrade('replay-miss', 'no recorded verdict for this request (replay mode never calls the model)');
  if (!client) return degrade('off', 'no llm endpoint configured');
  const est = estimateTokens(system) + estimateTokens(user) + maxTokens;
  const res = ledger ? ledger.reserve(scopes, est) : { ok: true, est, scopes: [] };
  if (!res.ok) return degrade('budget', res.reason);
  let out;
  try { out = await client.complete({ system, user, schema, check: o.check ?? schema, maxTokens }); }
  catch (e) {
    ledger?.settle(res, 0);
    const outcome = e?.outcome ?? 'endpoint-down';
    return degrade(outcome, String(e?.message ?? e).slice(0, 300), { tokens: 0 });
  }
  ledger?.settle(res, out.usage.total);
  ledger?.putVerdict({ req_hash: reqHash, hook, hook_version: String(version), model, posting_id: postingId, board, response: out.json, verdict: null, usage: out.usage });
  ledger?.audit({ hook, model, req_hash: reqHash, scope, outcome: 'ok', tokens: out.usage.total, ms: out.ms });
  return { ok: true, json: out.json, source: 'live', reqHash, usage: out.usage };
}
