// Step 3 of the profiler through a remote render service (Cloudflare Browser Run, madenetwork.de deploy/cloudflare/browser_render),
// with the local browser (./sniff.mjs, playwright-core) as the overflow path. OFF by default: profiler.mjs uses it only with
// --edge-render <service URL> (plus --edge-token-file <file> or JOBCRAWL_EDGE_TOKEN), and only where --browser would run the local one.
//
// Order per page:
//   1. the crawl policy here first (noFetchReason: login pages, recorded auth walls, opt-out hosts): refused pages reach neither
//      the service nor the local browser;
//   2. the service. A policy answer from the service (robots.txt, auth wall, cooldown, pace, TDM opt-out, a refused URL) is FINAL:
//      the local browser must not load what the service refused. An auth wall is recorded in the crawler's own auth-walls.json, the
//      Content-Signal in content-signals.json;
//   3. the local browser, created on first need, when the service answers quota_exhausted (its daily pace or monthly cap is spent),
//      busy, render_failed, or fails (network, timeout, HTTP 5xx, a rejected token). Each fallback is logged with its reason.
// The result has the shape of the local sniffer's ({ responses, html, requests, blocked, error, urls }) plus `via` and `edge`.
import { noFetchReason, checkResponse, noteSignals } from '../policy.mjs';

// service answers that end the attempt for this page (politeness): no local fallback
export const FINAL = new Set(['refused_url', 'refused_policy', 'refused_robots', 'refused_cooldown', 'refused_pace', 'refused_tdm', 'auth_wall', 'bad_request']);
// service answers that send the page to the local browser
export const FALLBACK = new Set(['quota_exhausted', 'busy', 'render_failed']);

const empty = (error, via, edge) => ({ responses: [], html: '', requests: 0, blocked: 0, error, urls: [], via, edge });

/**
 * endpoint: the service base URL; token: a fleet token (node or coordinator); local: async () => a local sniffer ({ sniff, close }) or
 * null when none is available; fetchImpl: the fetch for the service call (the real fetch, not the crawl's guarded one: the service is
 * not an employer site). Returns { sniff(url), close(), stats }.
 */
export function makeEdgeSniffer({ endpoint, token, local = null, reason = 'profiler browser shell', log = () => {}, timeoutMs = 90000, fetchImpl = globalThis.fetch, maxInFlight = 2 } = {}) {
  if (!endpoint || !token) throw new Error('edge render: endpoint and token are required');
  const base = String(endpoint).replace(/\/+$/, '');
  const stats = { edge_ok: 0, edge_final: 0, local: 0, local_unavailable: 0, policy_refused: 0, browser_seconds: 0, fallback_reasons: {} };
  let localP = null;
  const getLocal = () => (localP ??= Promise.resolve().then(() => (local ? local() : null)).catch((e) => { log(`edge render: local browser unavailable: ${e.message}`); return null; }));

  async function viaLocal(url, why) {
    stats.fallback_reasons[why.split(':')[0]] = (stats.fallback_reasons[why.split(':')[0]] ?? 0) + 1;
    const l = await getLocal();
    if (!l) { stats.local_unavailable++; log(`edge render ${hostOf(url)}: ${why}; no local browser`); return empty(`edge ${why}; no local browser`, 'none'); }
    stats.local++;
    log(`edge render ${hostOf(url)}: ${why}; local browser`);
    const s = await l.sniff(url);
    return { ...s, via: 'local', fallback: why };
  }

  // at most maxInFlight service calls at once (the service opens 2 sessions; more would answer `busy` and spill to the local browser
  // while budget remains): the profiler's other workers queue here
  let inFlight = 0;
  const waiters = [];
  const acquire = () => (inFlight < maxInFlight ? (inFlight++, Promise.resolve()) : new Promise((r) => waiters.push(r)));
  const release = () => { const next = waiters.shift(); if (next) next(); else inFlight--; };

  async function sniff(url) {
    const why = noFetchReason(url);
    if (why) { stats.policy_refused++; log(`edge render ${hostOf(url)}: not requested (${why})`); return empty(`policy: ${why}`, 'none'); }
    await acquire();
    let r;
    try { r = await callEdge(url); } finally { release(); }
    return r.fallback ? viaLocal(url, r.fallback) : r.result;
  }

  async function callEdge(url) {
    const done = (result) => ({ result });
    const fallback = (why) => ({ fallback: why });
    const t0 = Date.now();
    let res, body;
    try {
      res = await fetchImpl(`${base}/v1/render`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url, reason }), signal: AbortSignal.timeout(timeoutMs),
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      return fallback(`edge_error: ${String(e.message ?? e).slice(0, 120)}`);
    }
    if (!body || typeof body.status !== 'string') return fallback(`edge_error: HTTP ${res.status} without a status`);
    const st = body.status;
    const edge = { status: st, http_status: body.http_status ?? null, browser_seconds: body.browser_seconds ?? 0, screenshot: body.screenshot?.key ?? null,
      day_left: body.ledger?.day?.left ?? null, month_left: body.ledger?.month?.left ?? null, ms: Date.now() - t0 };
    stats.browser_seconds += edge.browser_seconds;
    if (body.content_signals) { try { noteSignals(new URL(url).hostname, body.content_signals); } catch { /* not a URL */ } }
    if (st === 'ok') {
      stats.edge_ok++;
      log(`edge render ${hostOf(url)}: ok HTTP ${edge.http_status}, ${edge.browser_seconds} browser-s, ${String(body.html ?? '').length} chars, day left ${edge.day_left} s`);
      return done({
        responses: (body.xhr_json ?? []).map((x) => ({ url: x.url, status: x.status, method: x.method, postData: x.postData, reqHeaders: {}, json: x.json, bytes: x.bytes })),
        html: body.html ?? '', requests: body.requests ?? 0, blocked: body.blocked ?? 0, error: body.error && !body.html ? body.error : '',
        urls: body.request_urls ?? [], final_url: body.final_url ?? null, via: 'edge', edge,
      });
    }
    if (FINAL.has(st)) {
      stats.edge_final++;
      // the service saw a login wall: the crawler never requests this URL again either
      if (st === 'auth_wall') checkResponse(url, { status: 401, headers: new Headers() });
      log(`edge render ${hostOf(url)}: ${st} (${body.reason ?? ''}); final, no local fallback`);
      return done(empty(`edge ${st}: ${body.reason ?? ''}`.slice(0, 200), 'edge', edge));
    }
    if (FALLBACK.has(st) || !res.ok) return fallback(`${st}: ${String(body.reason ?? body.error ?? '').slice(0, 120)}`);
    return fallback(`edge_unknown_status: ${st}`);
  }

  return {
    stats,
    sniff,
    async close() { if (localP) { const l = await localP; if (l) await l.close(); } },
  };
}

function hostOf(u) { try { return new URL(u).host; } catch { return String(u).slice(0, 60); } }

/** The edge settings from the profiler's arguments, or null (the default: off). opt(name) reads "--name value"; env: process.env. */
export function edgeOptions(opt, env = process.env, readFile) {
  const endpoint = opt('edge-render');
  if (!endpoint) return null;
  const file = opt('edge-token-file');
  const token = file ? String(readFile(file)).trim() : env.JOBCRAWL_EDGE_TOKEN;
  if (!token) throw new Error('--edge-render needs --edge-token-file <file> or JOBCRAWL_EDGE_TOKEN');
  return { endpoint, token };
}
