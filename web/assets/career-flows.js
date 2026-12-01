// Career flows: the ladder view (x = occupation groups of the Atlas in area order, y = level, arrows = observed net moves of >= 5 persons).
// Reads the data folder's side/career-ladder.json (config.json career_ladder, written by the Atlas build from public career datasets whose
// licence allows it). Aggregates only: no person, nothing about an individual. Nothing leaves the browser.
import { loadConfig, dataUrl, pageUrl, L, esc, pick } from './app.js';

const CSS = `
.cf-ctl{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:6px 0 12px;font-size:14px}
.cf-ctl label{display:flex;gap:6px;align-items:center}
.cf-row{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;align-items:start}
@media(min-width:1100px){.cf-row{grid-template-columns:minmax(0,1fr) 320px}}
.cf-chart{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
.cf-chart svg{display:block}
.cf-panel{border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:10px 12px;font-size:13.5px;min-width:0}
.cf-panel h2{font-size:15px;margin:2px 0 8px}
.cf-panel ol{margin:0;padding-left:18px}.cf-panel li{margin:3px 0}
.cf-panel .m{color:var(--muted);font-size:12px}
.cf-legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:var(--muted);margin:8px 0}
.cf-legend i{display:inline-block;width:18px;height:3px;border-radius:2px;margin-right:5px;vertical-align:middle}
.cf-note{font-size:12.5px;color:var(--muted);margin-top:10px}
.cf-col{cursor:pointer}.cf-col:hover rect.hit{fill:color-mix(in srgb,var(--accent) 10%,transparent)}
.cf-col.sel rect.hit{fill:color-mix(in srgb,var(--accent) 16%,transparent)}
.cf-arrow{cursor:pointer}
`;
const st = { min: 10, levelOnly: true, sel: -1 };   // level-changing moves by default; a selected column shows all its moves
const COLW = 26, TOP = 150, ROWH = 64, LEFT = 74;
const COLOR = { up: 'var(--accent, #2b6cb0)', across: 'color-mix(in srgb, var(--muted, #888) 70%, transparent)', down: '#c46a2b' };
const mount = document.getElementById('cf-mount');

function colLabel(c) { return pick(c.en || c.isco3, c.de || c.en || c.isco3); }
function levName(D, l) { const de = { entry: 'Einstieg', mid: 'Mitte', senior: 'Senior', lead: 'Leitung', exec: 'Geschäftsführung' }; const n = D.levels[l]; return pick(n, de[n] || n); }
function kind(a) { return a.to[1] > a.from[1] ? 'up' : a.to[1] < a.from[1] ? 'down' : 'across'; }

function render(D) {
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const src = Object.entries(D.sources || {}).map(([k, v]) => `${esc(k)} (${esc(v)})`).join(', ');
  mount.innerHTML = `
  <div class="cf-ctl">
    <label>${L('At least', 'Mindestens')} <input type="range" id="cf-min" min="5" max="300" step="5" value="${st.min}"> <b id="cf-min-v">${st.min}</b> ${L('persons per arrow', 'Personen je Pfeil')}</label>
    <label><input type="checkbox" id="cf-lev" checked> ${L('Only moves that change level (a selected group shows all its moves)', 'Nur Wechsel mit Stufenwechsel (eine gewählte Gruppe zeigt alle ihre Wechsel)')}</label>
  </div>
  <div class="cf-legend"><span><i style="background:${COLOR.up}"></i>${L('a level up', 'eine Stufe höher')}</span><span><i style="background:${COLOR.across}"></i>${L('same level, other group', 'gleiche Stufe, andere Gruppe')}</span><span><i style="background:${COLOR.down}"></i>${L('a level down', 'eine Stufe tiefer')}</span><span>${L('width: persons (net)', 'Breite: Personen (netto)')}</span></div>
  <div class="cf-row"><div class="cf-chart" id="cf-chart"></div><aside class="cf-panel" id="cf-panel"></aside></div>
  <p class="cf-note">${L('Observed, at least 5 persons per arrow; net moves (a to b minus b to a). Levels come from job titles. Sources: ', 'Beobachtet, mindestens 5 Personen je Pfeil; Nettowechsel (a nach b minus b nach a). Stufen aus den Stellentiteln. Quellen: ')}${src}. ${L('Aggregates only: nothing here describes or ranks an individual.', 'Nur Summen: nichts hier beschreibt oder bewertet eine einzelne Person.')}</p>`;
  const $ = (id) => document.getElementById(id);
  $('cf-min').addEventListener('input', (e) => { st.min = +e.target.value; $('cf-min-v').textContent = st.min; draw(D); });
  $('cf-lev').addEventListener('change', (e) => { st.levelOnly = e.target.checked; draw(D); });
  draw(D);
  panel(D);
}

function draw(D) {
  const C = D.columns, nL = D.levels.length, W = LEFT + C.length * COLW + 20, H = TOP + nL * ROWH + 10;
  const x = (c) => LEFT + c * COLW + COLW / 2, y = (l) => TOP + (nL - 1 - l) * ROWH + ROWH / 2;
  const arrows = D.ladder.filter((a) => a.n >= st.min && (st.sel >= 0 ? (a.from[0] === st.sel || a.to[0] === st.sel) : (!st.levelOnly || a.to[1] !== a.from[1])));
  const maxN = Math.max(1, ...arrows.map((a) => a.n));
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" role="img" aria-label="${esc(pick('Career flows ladder', 'Karrierewege-Leiter'))}">`;
  s += `<defs>${['up', 'across', 'down'].map((k) => `<marker id="cf-h-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="${COLOR[k]}"/></marker>`).join('')}</defs>`;
  // area bands
  let start = 0, band = 0;
  for (let i = 1; i <= C.length; i++) {
    if (i === C.length || C[i].region !== C[start].region) {
      const lab = C[start].region_label; const t = lab ? pick(lab[0], lab[1]) : '';
      s += `<rect x="${LEFT + start * COLW}" y="${TOP}" width="${(i - start) * COLW}" height="${nL * ROWH}" fill="${(C[start].region % 2) ? 'color-mix(in srgb,var(--line) 35%,transparent)' : 'transparent'}"/>`;
      const room = Math.max(3, Math.floor((i - start) * COLW / 6.2) + (band % 2 ? 0 : 0));
      s += `<text x="${LEFT + start * COLW + 3}" y="${TOP - 132 + (band % 2) * 13}" font-size="11" fill="var(--muted)"><title>${esc(t)}</title>${esc(t.length > room ? t.slice(0, room - 1) + '…' : t)}</text>`;
      start = i; band++;
    }
  }
  for (let l = 0; l < nL; l++) s += `<text x="${LEFT - 8}" y="${y(l) + 4}" text-anchor="end" font-size="12" fill="var(--ink)">${esc(levName(D, l))}</text><line x1="${LEFT}" x2="${W - 20}" y1="${y(l)}" y2="${y(l)}" stroke="var(--line)" stroke-dasharray="2 4"/>`;
  C.forEach((c, i) => {
    s += `<g class="cf-col${st.sel === i ? ' sel' : ''}" data-col="${i}"><rect class="hit" x="${LEFT + i * COLW}" y="${TOP - 120}" width="${COLW}" height="${nL * ROWH + 120}" fill="transparent"/>`;
    s += `<text transform="translate(${x(i) + 4},${TOP - 6}) rotate(-60)" font-size="11" fill="var(--ink)">${esc(colLabel(c).slice(0, 34))}</text><title>${esc(colLabel(c))} (ISCO ${esc(c.isco3)}, ${c.n_roles} ${esc(pick('open roles', 'offene Stellen'))})</title></g>`;
  });
  arrows.sort((a, b) => a.n - b.n).forEach((a) => {
    const k = kind(a), x0 = x(a.from[0]), y0 = y(a.from[1]), x1 = x(a.to[0]), y1 = y(a.to[1]);
    const w = 0.8 + 7 * Math.sqrt(a.n / maxN), bend = a.from[0] === a.to[0] ? 18 : Math.min(80, Math.abs(x1 - x0) * 0.25);
    const mx = (x0 + x1) / 2 + (a.from[0] === a.to[0] ? bend : 0), my = (y0 + y1) / 2 - (a.from[0] === a.to[0] ? 0 : bend);
    s += `<path class="cf-arrow" d="M${x0},${y0} Q${mx},${my} ${x1},${y1}" fill="none" stroke="${COLOR[k]}" stroke-width="${w.toFixed(1)}" stroke-opacity="0.75" marker-end="url(#cf-h-${k})"><title>${esc(colLabel(D.columns[a.from[0]]))} (${esc(levName(D, a.from[1]))}) → ${esc(colLabel(D.columns[a.to[0]]))} (${esc(levName(D, a.to[1]))}): ${a.n} ${esc(pick('persons net', 'Personen netto'))} (${a.gross} / ${a.back})</title></path>`;
  });
  s += '</svg>';
  const el = document.getElementById('cf-chart'); el.innerHTML = s;
  el.querySelectorAll('.cf-col').forEach((g) => g.addEventListener('click', () => { const i = +g.dataset.col; st.sel = st.sel === i ? -1 : i; draw(D); panel(D); }));
}

function panel(D) {
  const p = document.getElementById('cf-panel');
  if (st.sel < 0) {
    const ch = D.checks || {};
    p.innerHTML = `<h2>${L('How to read it', 'So lesen')}</h2><p>${L('Click a column to see where people from that group move next, and where they come from.', 'Eine Spalte anklicken: wohin Menschen aus dieser Gruppe als Nächstes wechseln und woher sie kommen.')}</p>
      <p class="m">${L('Of the moves that change level, this share goes up:', 'Von den Wechseln mit Stufenwechsel geht dieser Anteil nach oben:')} <b>${ch.net_up_share_of_level_changing != null ? Math.round(ch.net_up_share_of_level_changing * 100) + ' %' : '-'}</b></p>`;
    return;
  }
  const c = D.columns[st.sel], name = (i) => esc(colLabel(D.columns[i]));
  const out = D.ladder.filter((a) => a.from[0] === st.sel && a.to[0] !== st.sel).sort((a, b) => b.n - a.n).slice(0, 8);
  const inn = D.ladder.filter((a) => a.to[0] === st.sel && a.from[0] !== st.sel).sort((a, b) => b.n - a.n).slice(0, 8);
  const climb = D.ladder.filter((a) => a.from[0] === st.sel && a.to[0] === st.sel && a.to[1] > a.from[1]);
  const li = (a, i) => `<li>${name(i)} <span class="m">${esc(levName(D, a.from[1]))} → ${esc(levName(D, a.to[1]))}, ${a.n}</span></li>`;
  p.innerHTML = `<h2>${esc(colLabel(c))}</h2><p class="m">ISCO ${esc(c.isco3)} · ${c.n_roles} ${L('open roles on the Atlas', 'offene Stellen im Atlas')} · <a href="${pageUrl('atlas.html')}">${L('open the Atlas', 'Atlas öffnen')}</a></p>
    ${climb.length ? `<p class="m">${L('Steps up within the group:', 'Aufstiege innerhalb der Gruppe:')} ${climb.map((a) => `${esc(levName(D, a.from[1]))} → ${esc(levName(D, a.to[1]))} (${a.n})`).join(', ')}</p>` : ''}
    <h3>${L('Next moves (net persons)', 'Nächste Wechsel (Personen netto)')}</h3><ol>${out.map((a) => li(a, a.to[0])).join('') || `<li class="m">${L('none above the floor', 'keine über der Schwelle')}</li>`}</ol>
    <h3>${L('Coming from', 'Kommen von')}</h3><ol>${inn.map((a) => li(a, a.from[0])).join('') || `<li class="m">${L('none above the floor', 'keine über der Schwelle')}</li>`}</ol>`;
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
