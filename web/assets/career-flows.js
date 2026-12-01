// Career flows: the ladder view (x = occupation groups of the Atlas in area order, y = level, arrows = observed net moves of >= 5 persons).
// Reads the data folder's side/career-ladder.json (config.json career_ladder, written by the Atlas build from public career datasets whose
// licence allows it). Aggregates only: no person, nothing about an individual. Nothing leaves the browser.
import { loadConfig, dataUrl, pageUrl, L, esc, pick } from './app.js';

const CSS = `
.cf-ctl{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:6px 0 12px;font-size:14px}
.cf-ctl label{display:flex;gap:6px;align-items:center}
.cf-ctl button{all:unset;cursor:pointer;font-size:13px;padding:4px 11px;border:1px solid var(--accent-text);border-radius:14px;color:var(--accent-text)}
.cf-ctl button:focus-visible{outline:2px solid var(--accent)}
.cf-row{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;align-items:start}
@media(min-width:1100px){.cf-row{grid-template-columns:minmax(0,1fr) 320px}}
.cf-chart{border:1px solid var(--line);border-radius:10px;background:var(--panel);overflow:hidden}
.cf-chart svg{display:block;width:100%;height:auto}
.cf-panel{border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:10px 12px;font-size:13.5px;min-width:0;scrollbar-width:thin}
.cf-panel h2{font-size:15px;margin:2px 0 8px}.cf-panel h3{font-size:13px;margin:12px 0 4px;color:var(--muted);font-weight:600}
.cf-panel ol{margin:0;padding-left:18px}.cf-panel li{margin:3px 0}
.cf-panel .m{color:var(--muted);font-size:12px}
.cf-big{font-size:34px;line-height:1.1;font-weight:700;color:var(--accent-text);white-space:nowrap}
.cf-bigc{font-size:12.5px;color:var(--muted);margin:2px 0 8px}
.cf-legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:var(--muted);margin:8px 0}
.cf-legend i{display:inline-block;width:18px;height:3px;border-radius:2px;margin-right:5px;vertical-align:middle}
.cf-note{font-size:12.5px;color:var(--muted);margin-top:10px;max-width:90ch}
.cf-col{cursor:pointer}.cf-col:hover rect.hit{fill:color-mix(in srgb,var(--accent) 10%,transparent)}
.cf-col.sel rect.hit{fill:color-mix(in srgb,var(--accent) 16%,transparent)}
.cf-arrow{cursor:pointer;transition:stroke-opacity .15s}.cf-arrow:hover{stroke-opacity:.95!important}
.cf-go{all:unset;cursor:pointer;font-size:13px;color:var(--accent-text);text-decoration:underline}.cf-go:focus-visible{outline:2px solid var(--accent)}
`;
const st = { min: 10, levelOnly: true, open: -1, sel: null };   // open: the domain (region) shown as its occupation groups; sel: { u } the unit selected
const COLOR = { up: 'var(--accent, #2b6cb0)', across: 'color-mix(in srgb, var(--muted, #888) 70%, transparent)', down: '#c46a2b' };
const mount = document.getElementById('cf-mount');

const levName = (D, l) => { const de = { entry: 'Einstieg', mid: 'Fachkraft', senior: 'Senior', lead: 'Leitung', exec: 'Geschäftsführung' }, en = { entry: 'Entry', mid: 'Specialist', senior: 'Senior', lead: 'Lead', exec: 'Executive' }; const n = D.levels[l]; return pick(en[n] || n, de[n] || n); };
const kind = (a) => (a.tl > a.fl ? 'up' : a.tl < a.fl ? 'down' : 'across');
const regLabel = (D, r) => { const c = D.columns.find((x) => x.region === r), l = c && c.region_label; return l ? pick(l[0], l[1]) : pick(`Area ${r + 1}`, `Bereich ${r + 1}`); };
const colName = (c) => pick(c.en || c.isco3, c.de || c.en || c.isco3);
const short = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);

// the units on the x axis: every domain as one column, the opened one as its occupation groups; arrows are summed per unit and netted again
function model(D) {
  const regions = [...new Set(D.columns.map((c) => c.region))], units = [], colUnit = new Map();
  for (const r of regions) {
    const cols = D.columns.map((c, i) => [c, i]).filter(([c]) => c.region === r);
    if (r === st.open) cols.forEach(([c, i]) => { colUnit.set(i, units.length); units.push({ kind: 'c', region: r, label: colName(c), full: `${colName(c)} (ISCO ${c.isco3})`, n_roles: c.n_roles || 0 }); });
    else { cols.forEach(([, i]) => colUnit.set(i, units.length)); units.push({ kind: 'r', region: r, label: regLabel(D, r), full: regLabel(D, r), n_roles: cols.reduce((t, [c]) => t + (c.n_roles || 0), 0), groups: cols.length }); }
  }
  const sum = new Map();
  for (const a of D.ladder) { const uf = colUnit.get(a.from[0]), ut = colUnit.get(a.to[0]); if (uf === undefined || ut === undefined) continue; const k = `${uf}|${a.from[1]}|${ut}|${a.to[1]}`; sum.set(k, (sum.get(k) || 0) + a.n); }
  const arrows = [];
  for (const [k, n] of sum) { const [uf, fl, ut, tl] = k.split('|').map(Number); if (uf === ut && fl === tl) continue; const back = sum.get(`${ut}|${tl}|${uf}|${fl}`) || 0; if (n - back > 0) arrows.push({ uf, fl, ut, tl, n: n - back, gross: n }); }
  return { units, arrows };
}

function render(D) {
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const src = Object.entries(D.sources || {}).map(([k, v]) => `${esc(k)} (${esc(v)})`).join(', ');
  const top = Math.max(5, ...model(D).arrows.map((a) => a.n));
  // a start that shows the strongest moves and not a hairball: the lowest of 5, 10, 20 ... that leaves at most 25 arrows
  for (const m of [5, 10, 20, 40, 80, 160, 320, 640, 1280]) { st.min = m; if (model(D).arrows.filter((a) => a.n >= m && (!st.levelOnly || a.tl !== a.fl)).length <= 25) break; }
  mount.innerHTML = `
  <div class="cf-ctl">
    <label>${L('At least', 'Mindestens')} <input type="range" id="cf-min" min="5" max="${top}" step="5" value="${st.min}"> <b id="cf-min-v">${st.min}</b> ${L('persons per arrow', 'Personen je Pfeil')}</label>
    <label><input type="checkbox" id="cf-lev" checked> ${L('Only moves that change level', 'Nur Wechsel mit Stufenwechsel')}</label>
    <button type="button" id="cf-back" hidden>${L('← All domains', '← Alle Bereiche')}</button>
  </div>
  <div class="cf-legend"><span><i style="background:${COLOR.up}"></i>${L('a level up', 'eine Stufe höher')}</span><span><i style="background:${COLOR.across}"></i>${L('same level, other group', 'gleiche Stufe, andere Gruppe')}</span><span><i style="background:${COLOR.down}"></i>${L('a level down', 'eine Stufe tiefer')}</span><span>${L('width: persons (net)', 'Breite: Personen (netto)')}</span></div>
  <div class="cf-row"><div class="cf-chart" id="cf-chart"></div><aside class="cf-panel" id="cf-panel"></aside></div>
  <p class="cf-note" id="cf-note"></p>`;
  const $ = (id) => document.getElementById(id);
  // the words that name the minimum follow the slider: the page's intro and the note under the chart
  const note = () => {
    const t = pick(`Observed: arrows show net moves of at least ${st.min} persons (a to b minus b to a). Levels come from job titles. Click a domain to select it, click it again to open its occupation groups. Sources: `, `Beobachtet: Pfeile zeigen Nettowechsel von mindestens ${st.min} Personen (a nach b minus b nach a). Stufen aus den Stellentiteln. Eine Spalte anklicken wählt sie, ein zweiter Klick öffnet ihre Berufsgruppen. Quellen: `);
    $('cf-note').innerHTML = `${esc(t)}${src}. ${L('Aggregates only: nothing here describes or ranks an individual.', 'Nur Summen: nichts hier beschreibt oder bewertet eine einzelne Person.')}`;
    const ab = document.querySelector('.atl-about > p');
    if (ab) ab.textContent = pick(`Where people move next: observed moves between two consecutive jobs in public career datasets. Columns: the domains of the Atlas (click one to open its occupation groups); rows: level; arrows: net moves of at least ${st.min} persons, set with the slider (never fewer than five). Aggregates only: nothing here describes or ranks an individual.`, `Wohin Menschen als Nächstes wechseln: beobachtete Wechsel zwischen zwei aufeinanderfolgenden Stellen in öffentlichen Datensätzen von Lebensläufen. Spalten: die Bereiche des Atlas (anklicken öffnet ihre Berufsgruppen); Zeilen: Stufe; Pfeile: Nettowechsel von mindestens ${st.min} Personen, mit dem Regler einstellbar (nie unter fünf). Nur Summen: nichts hier beschreibt oder bewertet eine einzelne Person.`);
  };
  $('cf-min').addEventListener('input', (e) => { st.min = +e.target.value; $('cf-min-v').textContent = st.min; note(); draw(D); });
  $('cf-lev').addEventListener('change', (e) => { st.levelOnly = e.target.checked; draw(D); });
  $('cf-back').addEventListener('click', () => { st.open = -1; st.sel = null; draw(D); panel(D); });
  note(); draw(D); panel(D);
}

function draw(D) {
  const M = model(D), U = M.units, nL = D.levels.length, CW = U.length > 18 ? 50 : 64, LEFT = 96, TOPH = 150, ROWH = 62, W = LEFT + U.length * CW + 150, H = TOPH + nL * ROWH + 10;
  const x = (u) => LEFT + u * CW + CW / 2, y = (l) => TOPH + (nL - 1 - l) * ROWH + ROWH / 2;
  const arrows = M.arrows.filter((a) => a.n >= st.min && (st.sel ? (a.uf === st.sel.u || a.ut === st.sel.u) : (!st.levelOnly || a.tl !== a.fl)));
  const maxN = Math.max(1, ...arrows.map((a) => a.n)), sel = st.sel ? st.sel.u : -1;
  document.getElementById('cf-back').hidden = st.open < 0;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(pick('Career flows ladder', 'Karrierewege-Leiter'))}">`;
  s += `<defs>${['up', 'across', 'down'].map((k) => `<marker id="cf-h-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="${COLOR[k]}"/></marker>`).join('')}</defs>`;
  s += `<text x="12" y="${TOPH - 8}" font-size="11" fill="var(--muted)">${esc(pick('Level ↑', 'Stufe ↑'))}</text>`;
  for (let l = 0; l < nL; l++) s += `<text x="${LEFT - 8}" y="${y(l) + 4}" text-anchor="end" font-size="13" fill="var(--ink)">${esc(levName(D, l))}</text><line x1="${LEFT}" x2="${LEFT + U.length * CW}" y1="${y(l)}" y2="${y(l)}" stroke="var(--line)" stroke-dasharray="2 4"/>`;
  U.forEach((u, i) => {
    const lab = short(u.label, U.length > 18 ? 20 : 26);
    s += `<g class="cf-col${sel === i ? ' sel' : ''}" data-u="${i}" tabindex="0" role="button" aria-label="${esc(u.full)}"><rect x="${LEFT + i * CW}" y="0" width="${CW}" height="${H}" fill="${i % 2 ? 'color-mix(in srgb,var(--line) 30%,transparent)' : 'transparent'}"/><rect class="hit" x="${LEFT + i * CW}" y="0" width="${CW}" height="${H}" fill="transparent"/>`;
    s += `<text transform="translate(${x(i) + 5},${TOPH - 8}) rotate(-45)" font-size="12.5" fill="var(--ink)"${u.kind === 'r' ? ' font-weight="600"' : ''}>${esc(lab)}</text><title>${esc(u.full)}: ${u.n_roles} ${esc(pick('open roles', 'offene Stellen'))}</title></g>`;
  });
  arrows.sort((a, b) => a.n - b.n).forEach((a) => {
    const k = kind(a), x0 = x(a.uf), y0 = y(a.fl), x1 = x(a.ut), y1 = y(a.tl), same = a.uf === a.ut;
    const w = 0.7 + 4.5 * Math.sqrt(a.n / maxN), bend = same ? 18 : Math.min(80, Math.abs(x1 - x0) * 0.25);
    const mx = (x0 + x1) / 2 + (same ? bend : 0), my = (y0 + y1) / 2 - (same ? 0 : bend);
    const op = sel >= 0 ? 0.85 : 0.28;   // background arcs stay light; a selected unit's arrows are the strong ones; hovering one lifts it
    s += `<path class="cf-arrow" d="M${x0},${y0} Q${mx},${my} ${x1},${y1}" fill="none" stroke="${COLOR[k]}" stroke-width="${w.toFixed(1)}" stroke-opacity="${op}" marker-end="url(#cf-h-${k})"><title>${esc(U[a.uf].full)} (${esc(levName(D, a.fl))}) → ${esc(U[a.ut].full)} (${esc(levName(D, a.tl))}): ${a.n} ${esc(pick('persons net', 'Personen netto'))}</title></path>`;
  });
  s += '</svg>';
  const el = document.getElementById('cf-chart'); el.innerHTML = s;
  const pickU = (i) => { const u = U[i]; if (st.sel && st.sel.u === i && u.kind === 'r') { st.open = u.region; st.sel = null; } else if (st.sel && st.sel.u === i) st.sel = null; else st.sel = { u: i }; draw(D); panel(D); };
  el.querySelectorAll('.cf-col').forEach((g) => { g.addEventListener('click', () => pickU(+g.dataset.u)); g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickU(+g.dataset.u); } }); });
}

function panel(D) {
  const p = document.getElementById('cf-panel'), M = model(D);
  if (!st.sel) {
    const ch = D.checks || {}, v = ch.net_up_share_of_level_changing;
    p.innerHTML = `<h2>${L('How to read it', 'So lesen')}</h2><p>${L('Click a domain to see where people from it move next and where they come from; click it again to open its occupation groups.', 'Einen Bereich anklicken: wohin Menschen daraus als Nächstes wechseln und woher sie kommen; ein zweiter Klick öffnet seine Berufsgruppen.')}</p>
      ${v != null ? `<div class="cf-big">${Math.round(v * 100)}&nbsp;%</div><div class="cf-bigc">${L('of the moves that change level go up', 'der Wechsel mit Stufenwechsel gehen nach oben')}</div>` : ''}`;
    return;
  }
  const u = M.units[st.sel.u], name = (i) => esc(M.units[i].label);
  const out = M.arrows.filter((a) => a.uf === st.sel.u && a.ut !== st.sel.u).sort((a, b) => b.n - a.n).slice(0, 8);
  const inn = M.arrows.filter((a) => a.ut === st.sel.u && a.uf !== st.sel.u).sort((a, b) => b.n - a.n).slice(0, 8);
  const climb = M.arrows.filter((a) => a.uf === st.sel.u && a.ut === st.sel.u && a.tl > a.fl);
  const li = (a, i) => `<li>${name(i)} <span class="m">${esc(levName(D, a.fl))} → ${esc(levName(D, a.tl))}, ${a.n}</span></li>`;
  p.innerHTML = `<h2>${esc(u.full)}</h2><p class="m">${u.n_roles} ${L('open roles on the Atlas', 'offene Stellen im Atlas')}${u.kind === 'r' ? ` · ${u.groups} ${L('occupation groups', 'Berufsgruppen')} · <button type="button" class="cf-go" id="cf-open">${L('open them', 'öffnen')}</button>` : ''} · <a href="${pageUrl('atlas.html')}">${L('open the Atlas', 'Atlas öffnen')}</a></p>
    ${climb.length ? `<p class="m">${L('Steps up within it:', 'Aufstiege darin:')} ${climb.map((a) => `${esc(levName(D, a.fl))} → ${esc(levName(D, a.tl))} (${a.n})`).join(', ')}</p>` : ''}
    <h3>${L('Next moves (net persons)', 'Nächste Wechsel (Personen netto)')}</h3><ol>${out.map((a) => li(a, a.ut)).join('') || `<li class="m">${L('none above the floor', 'keine über der Schwelle')}</li>`}</ol>
    <h3>${L('Coming from', 'Kommen von')}</h3><ol>${inn.map((a) => li(a, a.uf)).join('') || `<li class="m">${L('none above the floor', 'keine über der Schwelle')}</li>`}</ol>`;
  const ob = document.getElementById('cf-open'); if (ob) ob.addEventListener('click', () => { st.open = u.region; st.sel = null; draw(D); panel(D); });
}

// ---- boot (last, so every const above is initialised)
const cfg = await loadConfig();
if (!cfg || !cfg.career_ladder || !cfg.career_ladder.file) {
  mount.innerHTML = `<p>${L('Career flows are not in this data folder yet.', 'Karrierewege sind in diesem Datenordner noch nicht enthalten.')}</p>`;
} else {
  const D = await fetch(dataUrl(cfg.career_ladder.file)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!D || D.version !== 1) mount.innerHTML = `<p>${L('Career flows could not be read.', 'Karrierewege konnten nicht gelesen werden.')}</p>`;
  else render(D);
}
