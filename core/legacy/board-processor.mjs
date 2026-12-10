// One board's answer applied to the legacy outputs: the body of crawl.mjs scan()'s per-board loop (crawl.mjs ~643-907), with every
// cycle-wide input passed in `ctx`. Used by the own-path writer (core/legacy/writer.mjs) for a whole cycle and, for boards whose outputs
// the new path owns, by the live crawl itself (crawl.mjs builds ctx from its own objects), so both run the same code.
//
// ctx: { companies, cfg, history, adm, lc, decide, reached, compiledFilters, titleRel, releasedAt, probation, isProtected, trustedSg,
//        guardState, crawlState, nowMs, stagger, date, at, boardAt, postedDate, noteHealth, noteDrop, problems, filling, stats, metaSeen, boardLabels,
//        boardNames, employerHasAts, openByBoard, openIndex, findOriginal, fpOf, loadApplyKeys, simHashCache, saveJd, jdExists, needLazyJd,
//        fresh, triageRows, flags: { all, jd, refreshOnly }, dryRun, junkGate, decisions, counts: { gatedSg, gatedProbation },
//        dirty: { labels, simHash, probation } }
import { fingerprintText } from '../../crawler/fingerprint.mjs';
import { isAggregatorRow, isAggregatorEntry, rowPostingKeys, setApplyKeys } from '../../crawler/crosslist.mjs';
import { isRelevantRole, strictVerdict, probationCycle, newProbation, PROBATION_VERDICT } from '../../crawler/relevance.mjs';
import { junkVerdict } from '../../crawler/junkgate.mjs';
import { livenessGuard, isCappedAnswer, hostOf } from '../../crawler/resilience.mjs';
import { merge as mergeLabel } from '../../crawler/board-labels.mjs';
import { norm, titleVerdictCompiled, locationVerdictCompiled } from './filters.mjs';

export const SHADOWED = 'shadowed by the employer ATS';

export function makeBoardProcessor(ctx) {
  const { companies, cfg, history, adm, lc, decide, reached, compiledFilters, titleRel, releasedAt, probation, isProtected, trustedSg,
    guardState, crawlState, nowMs, stagger, date, at, boardAt, postedDate, noteHealth, noteDrop, problems, filling, stats, metaSeen, boardLabels,
    boardNames, employerHasAts, openByBoard, openIndex, findOriginal, fpOf, loadApplyKeys, simHashCache, saveJd, jdExists, needLazyJd,
    fresh, triageRows, decisions } = ctx;
  const F = ctx.flags;
  return function processBoard(res, i) {
    const name = companies[i].name;
    const tr = (extra) => { const row = { ts: at().toISOString(), board: name, provider: res?.provider ?? res?.r?.provider ?? companies[i].provider ?? '?', host: res?.host ?? hostOf(companies[i], res?.r?.slug), ...(Number.isFinite(res?.ms) ? { ms: res.ms, budget_ms: res.budget_ms } : {}), ...extra }; triageRows.push(row); return row; };
    if (res?.skipped) { const row = tr({ cls: 'SKIPPED', code: '', detail: 'circuit breaker open' }); lc?.skippedOrFailed(name, row, 'SKIPPED'); return; }
    if (!res || res.error) {
      const t = res?.triage ?? { cls: 'OTHER', code: '', detail: 'failed' };
      const row = tr({ cls: t.cls, code: t.code, detail: t.detail });
      lc?.skippedOrFailed(name, row, t.cls);
      noteHealth(name, false, 0);
      return problems.push(`${name}: ${res?.error ?? 'failed'} [${t.cls}${t.code ? ' ' + t.code : ''}]`);
    }
    const trow = tr({ cls: res.jobs.length ? 'OK' : 'EMPTY_OK', code: '', detail: '', jobs: res.jobs.length, kept: 0 });
    if (!res.jobs.incomplete && isCappedAnswer(res.jobs.length)) {
      Object.defineProperty(res.jobs, 'incomplete', { value: { left: 0, note: `answer of exactly ${res.jobs.length}: a page cap, read as partial` }, enumerable: false });
      trow.detail = 'capped answer';
    }
    let boardKept = 0;
    let boardReleased = 0;
    noteHealth(name, true, res.jobs.length);
    const relMode = companies[i].relevance ?? (res.r.provider === 'mycareersfuture' ? 'strict' : 'off');
    const sgVerdict = (j) => { const v = relMode === 'off' ? null : strictVerdict(j, trustedSg, relMode); if (v) ctx.counts.gatedSg++; return v; };
    const isProb = companies[i].probation === true;
    const pst = isProb ? (probation[name] ??= newProbation(date)) : null;
    const protectedNow = isProb && isProtected(name);
    const probGated = isProb && !protectedNow && pst.state !== 'promoted' && pst.state !== 'protected';
    const pc = { relevant: 0, irrelevant: 0, samples: [] };
    const probVerdict = (j) => {
      if (!isProb) return null;
      if (isRelevantRole(j)) { pc.relevant++; return null; }
      pc.irrelevant++;
      if (pc.samples.length < 5) pc.samples.push(j.title);
      return probGated ? PROBATION_VERDICT : null;
    };
    const collectOnly = companies[i].collect_only === true;
    const live = new Set();
    if (companies[i].interval_hours) crawlState[name] = new Date(nowMs + Math.min(48, companies[i].interval_hours) * 36e5 * stagger(companies[i])).toISOString();
    if (res.jobs.incomplete) {
      if (res.jobs.incomplete.left > 0 && companies[i].interval_hours) crawlState[name] = new Date(nowMs).toISOString();
      filling.push(`${name}${res.jobs.incomplete.left ? ` ${res.jobs.incomplete.left} pages left` : ''}${res.jobs.incomplete.note ? ` (${res.jobs.incomplete.note})` : ''}`);
    }
    const siteOnly = companies[i].only_locations?.map(norm);
    const maxAggAge = (cfg.max_aggregator_age_days ?? 270) * 864e5;
    const staleVerdict = (j, board) => {
      if (!maxAggAge || !(/\(via /i.test(j.company ?? '') || boardNames.has(board))) return null;
      const d = Date.parse(String(j.postedAt ?? '').slice(0, 10));
      return d && at().getTime() - d > maxAggAge ? 'stale aggregator posting' : null;
    };
    const siteVerdict = (j) => (siteOnly && !siteOnly.some((k) => norm(j.location).includes(k)) ? 'location (site whitelist)' : null);
    const fromAggregator = isAggregatorEntry({ ...companies[i], provider: res.r.provider });
    const shadowVerdict = (j) => (fromAggregator && employerHasAts((j.company ?? '').replace(/\s*\(via [^)]*\)\s*$/i, '')) ? SHADOWED : null);
    for (const j of res.jobs) {
      stats.fetched++;
      live.add(j.url);
      if (j.meta) metaSeen.set(j.url, j.meta);
      if (j.orgMeta && mergeLabel(boardLabels, j.orgMeta, date)) ctx.dirty.labels = true;
      const normTitle = norm(j.title);
      const normLocation = norm(j.location);
      const broadWhy = F.all ? null : siteVerdict(j) ?? staleVerdict(j, name) ?? shadowVerdict(j) ?? titleVerdictCompiled(compiledFilters, normTitle, name) ?? locationVerdictCompiled(compiledFilters, normLocation, name);
      if (!broadWhy) boardKept++;
      const probWhy = probVerdict(j);
      let why = broadWhy ?? (F.all ? null : sgVerdict(j) ?? probWhy);
      let extraOnly = (collectOnly && !why) || ((broadWhy === 'no-positive-title' || broadWhy === 'negative-title')
        && !(sgVerdict(j) ?? probWhy) && !locationVerdictCompiled(compiledFilters, normLocation, name));
      if (why === PROBATION_VERDICT) ctx.counts.gatedProbation++;
      if (why === SHADOWED) stats.shadowed++;
      const prior = history.get(j.url);
      if (titleRel && extraOnly && !collectOnly && !fromAggregator && titleRel.boards.has(name) && (prior || !F.refreshOnly)) {
        const already = prior?.status === 'open';
        if (already || (titleRel.used < titleRel.maxCycle && boardReleased < titleRel.maxBoard)) {
          if (!already) { titleRel.used++; boardReleased++; titleRel.released++; } else titleRel.kept++;
          if (!releasedAt.has(j.url)) releasedAt.set(j.url, date);
          why = null; extraOnly = false;
        } else titleRel.deferred++;
      }
      if (prior) {
        if (!prior.posted) prior.posted = postedDate(j.postedAt);
        if (/^insert title of the position/i.test(prior.title) && j.title && !/^insert title of the position/i.test(j.title)) prior.title = j.title;
        if (j.location && (!prior.location || prior.location === '?')) prior.location = j.location;
        if (j.company && (!prior.company || prior.company === name)) prior.company = j.company;
        if ((why || extraOnly) && adm.mayHide(j.url, name, why ?? '', prior.status === 'open' || prior.status === 'dup')) {
          prior.last_seen = date;
          continue;
        }
        if (why || extraOnly) {
          if (extraOnly) { prior.status = 'extra'; prior.last_seen = date; stats.extra = (stats.extra ?? 0) + 1; if (collectOnly) stats.collectOnly = (stats.collectOnly ?? 0) + 1; continue; }
          prior.status = 'filtered';
          prior.last_seen = date;
          stats.filtered++;
          noteDrop(why, name, normTitle);
          continue;
        }
        stats.seen++;
        prior.last_seen = date;
        adm.admit(j.url, name);
        if (prior.status === 'dup') {
          loadApplyKeys(prior);
          const pfp = fpOf(prior);
          const orig = pfp || rowPostingKeys(prior).length ? findOriginal(pfp, prior) : undefined;
          if (orig && isAggregatorRow(orig.row, boardNames) && !isAggregatorRow(prior, boardNames)) {
            orig.row.status = 'dup';
            prior.status = 'open';
            openIndex.push({ fp: pfp, row: prior });
          } else if (orig) {
            continue;
          } else {
            prior.status = 'open';
            if (pfp || rowPostingKeys(prior).length) openIndex.push({ fp: pfp, row: prior });
            fresh.push({ ...prior, seniority: compiledFilters.seniorityMatcher(norm(prior.title)), posted: prior.posted, board: name });
          }
        }
        prior.status = 'open';
        if (F.jd) {
          if (j.description) saveJd(prior, j);
          else if (!jdExists(prior.url)) needLazyJd.push({ row: prior, j, r: res.r });
        }
        continue;
      }
      if (F.refreshOnly) { stats.skippedNew = (stats.skippedNew ?? 0) + 1; continue; }
      if (why || extraOnly) {
        if (extraOnly) {
          history.set(j.url, { url: j.url, company: j.company || name, title: j.title, location: j.location, first_seen: date, last_seen: date, status: 'extra', posted: postedDate(j.postedAt) });
          stats.extra = (stats.extra ?? 0) + 1;
          if (collectOnly) stats.collectOnly = (stats.collectOnly ?? 0) + 1;
          continue;
        }
        stats.filtered++;
        history.set(j.url, { url: j.url, company: j.company || name, title: j.title, location: j.location, first_seen: date, last_seen: date, status: 'filtered', posted: postedDate(j.postedAt) });
        noteDrop(why, name, normTitle);
        continue;
      }
      const companyName = j.company || name;
      adm.admit(j.url, name);
      const fp = j.description ? fingerprintText(j.description) : '';
      const row = { url: j.url, company: companyName, title: j.title, location: j.location, first_seen: date, last_seen: date, status: 'open', posted: postedDate(j.postedAt) };
      if (isAggregatorRow(row, boardNames) && j.description) setApplyKeys(row, j.description);
      const original = fp || rowPostingKeys(row).length ? findOriginal(fp, row) : undefined;
      if (original) {
        stats.crosslisted++;
        simHashCache[j.url] = fp;
        ctx.dirty.simHash = true;
        const keep = original.row;
        if (isAggregatorRow(keep, boardNames) && !isAggregatorRow(row, boardNames)) {
          history.set(keep.url, { ...keep, status: 'dup', last_seen: date });
          history.delete(j.url);
          Object.assign(keep, { url: j.url, company: companyName, last_seen: date });
          history.set(j.url, keep);
          simHashCache[j.url] = fp;
          if (F.jd && j.description) saveJd(keep, j);
        } else {
          row.status = 'dup';
          history.set(j.url, row);
        }
        continue;
      }
      history.set(j.url, row);
      if (fp || rowPostingKeys(row).length) openIndex.push({ fp, row });
      if (fp) { simHashCache[j.url] = fp; ctx.dirty.simHash = true; }
      if (F.jd) {
        if (j.description) saveJd(row, j);
        else needLazyJd.push({ row, j, r: res.r });
      }
      fresh.push({ ...row, seniority: compiledFilters.seniorityMatcher(normTitle), board: name });
    }
    trow.kept = boardKept;
    if (isProb && !ctx.dryRun && !ctx.massFail) {
      const employerMismatch = companies[i].employer_mismatch ? String(companies[i].employer_mismatch) : '';
      let junkHold = '';
      const junkGate = ctx.junkGate ?? 'report';
      if (junkGate !== 'off' && probGated) {
        const jv = junkVerdict(res.jobs, { ...companies[i], provider: res.r.provider });
        if (jv.hold) {
          pst.junk = { at: date, reasons: jv.reasons, n: jv.n, job_like: jv.jobLikeFrac, token: jv.tokenFrac };
          problems.push(`JUNK GATE (${junkGate}): ${name} - ${jv.reasons.join('; ')}`);
          if (junkGate === 'hold') junkHold = jv.reasons.join('; ');
        } else delete pst.junk;
      }
      probationCycle(pst, { ok: true, total: res.jobs.length, relevant: pc.relevant, irrelevant: pc.irrelevant, samples: pc.samples, protectedNow, now: date, employerMismatch, junkHold });
      if (employerMismatch) problems.push(`EMPLOYER MISMATCH: ${name} stays on probation (${employerMismatch})`);
      ctx.dirty.probation = true;
      if (pst.state === 'disabled') problems.push(`PROBATION: ${name} disabled - ${pst.reason}`);
      else if (probGated && pst.state === 'promoted') problems.push(`PROBATION: ${name} promoted (${pc.relevant} relevant roles)`);
    }
    if (res.jobs.incomplete) { lc?.fetched(name, trow, live, { cls: 'INCOMPLETE', complete: false }); return; }
    const openRows = (openByBoard.get(name) ?? []).filter((row) => row.status === 'open'), missing = openRows.filter((row) => !live.has(row.url));
    if (missing.length) {
      const gd = livenessGuard(guardState, name, openRows.length, openRows.length - missing.length, { emptyOk: res.jobs.emptyOk === true, date });
      if (gd.hold) {
        trow.cls = 'SUSPECT_DROP'; trow.detail = `${openRows.length - missing.length} of ${openRows.length} open roles still listed; kept open (${gd.n} of 3)`;
        problems.push(`GUARD ${name}: ${trow.detail}`);
        lc?.fetched(name, trow, live, { cls: 'SUSPECT_DROP', complete: false });
        return;
      }
      if (gd.confirmed) problems.push(`GUARD ${name}: ${gd.n} fetches in a row with under half of its ${openRows.length} open roles listed; closing ${missing.length}`);
    } else delete guardState[name];
    lc?.fetched(name, trow, live, { cls: trow.cls, complete: res.jobs.length > 0 || res.jobs.emptyOk === true, emptyOk: res.jobs.emptyOk === true });
    // The floor of closable() is judged at the moment THIS board was processed. The live crawl evaluates it with its wall clock; a writer that
    // replays the cycle later passes that moment in ctx.boardAt(name) (else a role whose 24 h floor falls between the two is closed by one
    // writer and kept by the other: 2 Dec 14:25Z, margin 22 s).
    const lcAt = boardAt?.(name) ?? undefined;
    let held = 0;
    if (reached) { try { reached(name); } catch {} }   // never throws (any error: the legacy rule for that board)
    for (const row of openRows) {
      if (!live.has(row.url)) {
        if (lc?.mode === 'on' && !lc.closable(row.url, lcAt)) { held++; continue; }
        if (adm.mayClose(row.url, name)) continue;
        let byNew = null;
        if (decide) { try { byNew = decide(name, row.url); } catch { byNew = null; } }
        if (byNew === false) { decisions.kept_by_new++; continue; }
        if (byNew === true) decisions.closed_by_new++; else decisions.legacy_rule++;
        row.status = 'gone';
        problems.push(`GONE: ${row.company} - ${row.title} (${row.url})`);
      }
    }
    if (!isAggregatorEntry({ ...companies[i], provider: res.r.provider })) {
      const own = new Set(openRows);
      for (const u of adm.saidGone(name)) {
        const row = history.get(u);
        if (!row || row.status !== 'open' || own.has(row)) continue;
        if (lc?.mode === 'on' && !lc.closable(u, lcAt)) { held++; continue; }
        if (adm.mayClose(u, name)) continue;
        row.status = 'gone';
        problems.push(`GONE: ${row.company} - ${row.title} (${row.url})`);
      }
    }
    if (held) problems.push(`LIFECYCLE ${name}: ${held} missing roles kept open (under the miss count or the time floor)`);
  };
}
