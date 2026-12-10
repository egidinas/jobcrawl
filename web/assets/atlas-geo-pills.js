// Geography pills and pins (Package B). A DOM layer over the geography canvas that changes with the zoom:
//   zoomed out  country pills (code, name, open roles)       - from the place file's rows (every role with a country)
//   zoomed in   city pills (name, open roles)                 - only roles with a real place (the place file's coordinates), each to its nearest city
//   street      company pins (logo or monogram)               - only verified exact sites (side/company-pins.json, precision 'site'); every other employer stays inside its city pill
// Counts follow the field chips (the page's own selection, PA.D.sel). A region header ("Bavaria · N employers · M open roles") and a list
// beside the map (a bottom sheet on a phone) name the same set. "Hiring now" shows or hides the pinned companies without open roles; the status
// words are the owner's (side/company-status.json): "Hiring · N open roles", "No open roles found (checked <date>)", "Careers page watched".
// The view and the filters live in the address (#v=lat,lon,deg&f=...&hn=0&pin=slug), so a link opens the same picture.
// Nothing is invented: a point is drawn only where the data has one. No external request (logos are the site's own files or a monogram).
// Hubs (Package B2): below the country tier the cities are folded into metro hubs (hubsOf: a radius that follows the zoom, never across a country
// border, across a state border when the metro does) and drawn as circles whose AREA is the hub's open roles, under the labels. Only the largest hubs
// get a label (a budget that grows with the zoom, a minimum size); the others stay unlabelled dots with a tooltip. Only hubs inside the selected scope
// (the country of the view, or the view for Europe/worldwide) are drawn. The list lists the same hubs with the same counts. Labels name what the canvas
// shades: countries above 25 degrees, German states (and their names) from there to 8.9 degrees, then hubs only (counties are shaded).
// atlas.js loads this module after the first geography draw and gives it a narrow API (see pillsApi there); ?pills=0 keeps the classic labels.

const CSS = `
.gp-wrap{display:flex;gap:12px;align-items:stretch}.gp-wrap>.atlas-stage{flex:1 1 auto;min-width:0}
.gp-layer{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:1}
.gp-pill{all:unset;box-sizing:border-box;position:absolute;left:0;top:0;pointer-events:auto;cursor:pointer;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px 0 6px;border-radius:13px;background:color-mix(in srgb,var(--paper) 90%,transparent);border:1px solid color-mix(in srgb,var(--accent-text) 55%,var(--line));color:var(--ink);font:600 12.5px/1 'Hanken Grotesk',system-ui,sans-serif;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.35);will-change:transform;transition:opacity .15s}
.gp-pill:hover,.gp-pill:focus-visible{border-color:var(--accent-text);background:var(--paper);z-index:3;outline:none}.gp-pill:focus-visible{box-shadow:0 0 0 2px var(--accent)}
.gp-pill .gp-cc{font:700 10px/1 'Martian Mono',ui-monospace,monospace;letter-spacing:.03em;padding:3px 4px;border-radius:4px;background:color-mix(in srgb,var(--accent-text) 22%,transparent);color:var(--accent-text)}
.gp-pill b{color:var(--accent-text);font-weight:700;font-variant-numeric:tabular-nums}
.gp-pill.gp-city{height:24px;padding:0 9px;font-size:12px}
.gp-hub{all:unset;box-sizing:border-box;position:absolute;left:0;top:0;pointer-events:auto;cursor:pointer;border-radius:50%;background:color-mix(in srgb,var(--accent) 38%,transparent);border:1.5px solid color-mix(in srgb,var(--accent-text) 85%,transparent);will-change:transform}
.gp-hub::before{content:'';position:absolute;inset:-5px;border-radius:50%}
.gp-hub:hover,.gp-hub:focus-visible{background:color-mix(in srgb,var(--accent) 60%,transparent);outline:none;border-color:var(--accent-text)}.gp-hub:focus-visible{box-shadow:0 0 0 2px var(--accent)}
.gp-hub.gp-out{background:color-mix(in srgb,var(--muted) 45%,transparent);border-width:1px;border-color:color-mix(in srgb,var(--muted) 70%,transparent);opacity:.7}
.gp-hub.gp-dot2{background:color-mix(in srgb,var(--accent) 28%,transparent);border-width:1px;border-color:color-mix(in srgb,var(--accent-text) 55%,transparent)}
.gp-hub .gp-lb{position:absolute;white-space:normal;text-align:center;width:max-content;max-width:150px;line-height:1.08!important;height:auto!important;padding:1px 7px;border-radius:10px;background:color-mix(in srgb,var(--paper) 88%,transparent);color:var(--ink);font-weight:600;font-family:'Hanken Grotesk',system-ui,sans-serif;box-shadow:0 1px 5px rgba(0,0,0,.4);pointer-events:auto}.gp-hub .gp-lb b{color:var(--accent-text);font-weight:700;font-variant-numeric:tabular-nums}
.gp-reg{all:unset;box-sizing:border-box;position:absolute;left:0;top:0;pointer-events:auto;cursor:pointer;white-space:normal;text-align:center;line-height:1.1!important;padding:1px 6px;border-radius:9px;color:var(--ink);opacity:.55;font:600 11px/16px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:0;text-transform:none;text-shadow:0 0 4px var(--paper),0 0 4px var(--paper);will-change:transform}.gp-reg:hover,.gp-reg:focus-visible{opacity:1;outline:none;background:color-mix(in srgb,var(--paper) 80%,transparent)}.gp-reg b{color:var(--accent-text);font-weight:700}
.gp-dense .gp-hub{background:transparent!important;border-color:transparent!important;box-shadow:none!important}.gp-dense .gp-hub .gp-lb{background:transparent;box-shadow:none;padding:0 2px;color:#fff;font-weight:600;opacity:.92;text-shadow:0 0 3px #05060c,0 0 3px #05060c,0 0 7px #05060c}.gp-dense .gp-hub .gp-lb b{color:#fff;opacity:.7;font-weight:600}.gp-dense .gp-out,.gp-dense .gp-pin{display:none}.gp-dense .gp-pill{background:transparent;border-color:transparent;color:#fff;text-shadow:0 0 3px #05060c,0 0 3px #05060c,0 0 7px #05060c}.gp-dense .gp-pill .gp-cc{background:transparent;color:#fff;opacity:.7}.gp-dense .gp-pill b{color:#fff;opacity:.75}
.gp-pin{all:unset;box-sizing:border-box;position:absolute;left:0;top:0;pointer-events:auto;cursor:pointer;width:36px;height:36px;border-radius:50%;background:#fff;border:2px solid var(--accent-text);box-shadow:0 3px 10px rgba(0,0,0,.45);will-change:transform;display:flex;align-items:center;justify-content:center;z-index:2}
.gp-pin:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.gp-pin.gp-off{opacity:.6;border-style:dashed;border-color:var(--muted)}.gp-pin.gp-sel{z-index:4;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 45%,transparent),0 3px 10px rgba(0,0,0,.45)}
.gp-pin .atlas-co-logo{margin:0;width:100%;height:100%;border-radius:50%;background:#fff}.gp-pin .atlas-co-logo img{padding:4px}.gp-pin .atlas-co-logo.mono{font-size:12px}
.gp-pin .gp-n{position:absolute;right:-8px;top:-8px;min-width:18px;height:18px;padding:0 4px;box-sizing:border-box;border-radius:9px;background:var(--accent);color:var(--btn-fg,#fff);font:700 10.5px/18px 'Hanken Grotesk',system-ui,sans-serif;text-align:center}
.gp-pin.gp-dot{width:14px;height:14px;border-width:2px;background:var(--accent-text)}.gp-pin.gp-dot .atlas-co-logo,.gp-pin.gp-dot .gp-n{display:none}
.gp-pin.gp-bub{background:var(--accent);border-color:var(--paper);color:var(--btn-fg,#fff);font:700 13px/1 'Hanken Grotesk',system-ui,sans-serif;width:38px;height:38px}.gp-pin.gp-bub b{font-weight:700}
.gp-card{position:absolute;pointer-events:auto;z-index:6;width:260px;max-width:calc(100% - 16px);box-sizing:border-box;padding:12px 30px 12px 12px;border:1px solid var(--line);border-radius:10px;background:var(--paper);color:var(--ink);font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:6px}
.gp-card[hidden]{display:none}.gp-card .gp-ch{display:flex;gap:10px;align-items:center}.gp-card .atlas-co-logo{width:36px;height:36px;margin:0;flex:none}.gp-card .gp-cn{font-weight:700;font-size:14.5px;overflow-wrap:anywhere}
.gp-card .gp-st{font-size:12.5px;color:var(--muted)}.gp-card .gp-st.gp-hire{color:var(--accent-text);font-weight:600}
.gp-card a{color:var(--accent-text);text-decoration:none;font-size:12.5px}.gp-card a:hover{text-decoration:underline}.gp-card .gp-links{display:flex;flex-wrap:wrap;gap:4px 14px}
.gp-x{all:unset;cursor:pointer;position:absolute;right:6px;top:5px;width:22px;height:22px;text-align:center;line-height:22px;font-size:16px;color:var(--muted)}.gp-x:focus-visible{outline:2px solid var(--accent)}
.gp-panel{box-sizing:border-box;display:flex;flex-direction:column;min-height:0;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--ink);overflow:hidden}
.gp-wrap>.gp-panel{flex:0 0 340px;width:340px}
.gp-head{padding:12px 14px 10px;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
.gp-title{margin:0;font:700 16px/1.25 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink)}.gp-sub{font-size:12.5px;color:var(--muted);line-height:1.45}.gp-sub b{color:var(--ink);font-variant-numeric:tabular-nums}
.gp-tools{display:flex;gap:6px 8px;flex-wrap:wrap;align-items:center}
.gp-tg{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:7px;font-size:12.5px;padding:4px 10px 4px 6px;border:1px solid var(--line);border-radius:14px;color:var(--muted)}.gp-tg:focus-visible{outline:2px solid var(--accent)}
.gp-tg i{display:inline-block;width:26px;height:15px;border-radius:8px;background:var(--line);position:relative;transition:background .15s}.gp-tg i::after{content:'';position:absolute;left:2px;top:2px;width:11px;height:11px;border-radius:50%;background:var(--paper);transition:transform .15s}
.gp-tg[aria-pressed=true]{color:var(--ink);border-color:var(--accent-text)}.gp-tg[aria-pressed=true] i{background:var(--accent)}.gp-tg[aria-pressed=true] i::after{transform:translateX(11px)}
.gp-list{list-style:none;margin:0;padding:4px 0;overflow:auto;flex:1 1 auto;min-height:0}
.gp-row{all:unset;box-sizing:border-box;display:flex;gap:10px;align-items:center;width:100%;padding:7px 14px;cursor:pointer;font-size:13px}.gp-row:hover,.gp-row:focus-visible{background:color-mix(in srgb,var(--accent) 12%,transparent);outline:none}
.gp-row .gp-rn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gp-row b{color:var(--accent-text);font-variant-numeric:tabular-nums}.gp-row .gp-rs{display:block;font-size:11.5px;color:var(--muted);white-space:normal}
.gp-row .atlas-co-logo{width:24px;height:24px;margin:0;flex:none}
.gp-gh{padding:8px 14px 3px;font:700 11px/1.3 'Martian Mono',ui-monospace,monospace;letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
.gp-tot{font-size:11px;color:var(--muted);margin-left:-4px}
.gp-method{font-size:12.5px;color:var(--muted);line-height:1.45}.gp-method>summary{cursor:pointer;color:var(--accent-text);list-style:none;width:max-content}.gp-method>summary::-webkit-details-marker{display:none}
.gp-method[open]>summary{margin-bottom:4px}.gp-ms,.gp-mf{max-width:70ch}.gp-mf{margin-top:6px;font-size:11.5px}
.gp-list{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--muted) 55%,transparent) transparent}.gp-list::-webkit-scrollbar{width:8px}.gp-list::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--muted) 45%,transparent);border-radius:4px}
.gp-foot{padding:8px 14px;border-top:1px solid var(--line);font-size:11.5px;color:var(--muted);line-height:1.45}
.gp-layer button,.gp-layer .gp-lb{touch-action:none}
.gp-grab{display:none}.gp-panel[hidden],.gp-layer[hidden]{display:none}
@media(max-width:1099px){.gp-wrap{display:block}
 .atlas-stage>.gp-panel{position:absolute;left:0;right:0;bottom:0;z-index:5;border-radius:12px 12px 0 0;border-width:1px 0 0;max-height:46%;box-shadow:0 -6px 20px rgba(0,0,0,.4)}
 .gp-panel .gp-list,.gp-panel .gp-foot{display:none}.gp-panel.gp-open .gp-list,.gp-panel.gp-open .gp-foot{display:block}.gp-panel.gp-open{max-height:62%}
 .gp-grab{all:unset;display:block;cursor:pointer;width:100%;height:20px;position:relative}.gp-grab::after{content:'';position:absolute;left:50%;top:8px;width:38px;height:4px;margin-left:-19px;border-radius:2px;background:var(--muted);opacity:.7}.gp-grab:focus-visible{outline:2px solid var(--accent)}
 .gp-sub{display:none}.gp-panel.gp-open .gp-sub{display:block}
 .gp-panel:not(.gp-open) .gp-method,.gp-panel:not(.gp-open) .gp-tools{display:none}   /* collapsed: the handle and the head line only */
 .gp-head{padding:0 12px 8px;border:0}.gp-panel.gp-open .gp-head{border-bottom:1px solid var(--line)}.gp-title{font-size:14.5px}
 .gp-pill{height:24px;font-size:12px}.gp-card{width:calc(100% - 16px)}}
@media(prefers-reduced-motion:reduce){.gp-pill,.gp-tg i,.gp-tg i::after{transition:none}}
`;

const EUROPE = [-25, 34, 45, 72], BAV = [8.97, 47.27, 13.84, 50.56];
const CITY_KM = 40, PIN_DEG = 1.6, CITY_DEG = 14;
const DE_STATES = { DE1: ['Baden-Württemberg', 'Baden-Württemberg'], DE2: ['Bavaria', 'Bayern'], DE3: ['Berlin', 'Berlin'], DE4: ['Brandenburg', 'Brandenburg'], DE5: ['Bremen', 'Bremen'], DE6: ['Hamburg', 'Hamburg'], DE7: ['Hesse', 'Hessen'], DE8: ['Mecklenburg-Vorpommern', 'Mecklenburg-Vorpommern'], DE9: ['Lower Saxony', 'Niedersachsen'], DEA: ['North Rhine-Westphalia', 'Nordrhein-Westfalen'], DEB: ['Rhineland-Palatinate', 'Rheinland-Pfalz'], DEC: ['Saarland', 'Saarland'], DED: ['Saxony', 'Sachsen'], DEE: ['Saxony-Anhalt', 'Sachsen-Anhalt'], DEF: ['Schleswig-Holstein', 'Schleswig-Holstein'], DEG: ['Thuringia', 'Thüringen'] };
const HUB_KM = [[18, 40], [10, 32], [5, 26], [2.5, 16], [1, 10], [0, 6]];   // [from this many degrees of view, merge radius in km]: a metro folds in its suburbs at region zoom and splits as you zoom in
const hubKm = (deg) => { for (const [d, k] of HUB_KM) if (deg >= d) return k; return 6; };
const TIER_STATE_DEG = 25, TIER_COUNTY_DEG = 8.9;   // as paTier in atlas.js: the canvas shades countries above 25 degrees, states to 8.9, counties below
const fmt = (n, de) => n.toLocaleString(de ? 'de-DE' : 'en');
const mercLon = (x) => x * 360 - 180, mercLat = (y) => 180 / Math.PI * Math.atan(Math.sinh(Math.PI * (1 - 2 * y)));
const kmBetween = (a, b, c, d) => { const p = Math.PI / 180, x = (c - a) * p * Math.cos((b + d) / 2 * p), y = (d - b) * p; return 6371 * Math.hypot(x, y); };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function init(api) {
  const { stage, PA, L } = api, de = () => api.isDe();
  const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
  const S = { hn: true, logos: false, pin: null, key: null, t0: performance.now(), pins: [], status: null, statusP: null, lastHash: '', level: '', geo: null, rec: null, open: false, hashApplied: false };

  // ---- the layer, the card and the panel
  const layer = document.createElement('div'); layer.className = 'gp-layer'; layer.setAttribute('role', 'group'); layer.setAttribute('aria-label', api.pick('Places and companies', 'Orte und Firmen'));
  const card = document.createElement('div'); card.className = 'gp-card'; card.hidden = true; card.setAttribute('role', 'dialog');
  stage.appendChild(layer); layer.appendChild(card);
  const panel = document.createElement('section'); panel.className = 'gp-panel'; panel.setAttribute('aria-label', api.pick('Region summary and list', 'Region und Liste'));
  panel.innerHTML = `<button type="button" class="gp-grab" aria-label="${esc(api.pick('Show or hide the list', 'Liste ein- oder ausblenden'))}" aria-expanded="false"></button>
<div class="gp-head"><h3 class="gp-title"></h3><div class="gp-sub"></div><div class="gp-tools"><button type="button" class="gp-tg" id="gp-hn" aria-pressed="true"><i></i>${esc(api.pick('Hiring now', 'Stellen offen'))}</button></div></div>
<ul class="gp-list" role="list"></ul><div class="gp-foot"></div>`;
  const wrap = document.createElement('div'); wrap.className = 'gp-wrap'; stage.parentNode.insertBefore(wrap, stage); wrap.appendChild(stage);
  const mq = matchMedia('(min-width:1100px)'), place = () => { if (mq.matches) { if (panel.parentNode !== wrap) wrap.appendChild(panel); } else if (panel.parentNode !== stage) stage.appendChild(panel); sync(); };
  const $t = panel.querySelector('.gp-title'), $s0 = panel.querySelector('.gp-sub'), $l = panel.querySelector('.gp-list'), $f = panel.querySelector('.gp-foot'), $hn = panel.querySelector('#gp-hn'), $g = panel.querySelector('.gp-grab');
  // the method prose (what is counted, how, the scale) is in ONE toggle, "Counts & method", at most 70 characters wide (owner 2026-12-01: the same text stood three times)
  const $det = document.createElement('details'); $det.className = 'gp-method';
  $det.innerHTML = `<summary>${esc(api.pick('Counts & method', 'Zahlen & Methode'))}</summary><div class="gp-ms"></div><div class="gp-mf"></div>`;
  $s0.replaceWith($det); const $s = $det.querySelector('.gp-ms'), $mf = $det.querySelector('.gp-mf');
  panel.querySelector('.gp-foot').hidden = true;
  mq.addEventListener ? mq.addEventListener('change', place) : mq.addListener(place);

  // ---- data: the countries, the cities, the located roles' nearest city
  const D = PA.D, N = D.N, idIx = new Map(D.ids.map((id, i) => [id, i]));
  const W = api.GEO().scopes.worldwide, K = W && W.box && W.w ? (W.box[2] - W.box[0]) / W.w : 1, wx = (x) => (W ? W.box[0] : 0) + x * K, wy = (y) => (W ? W.box[1] : 0) + y * K;
  const wd = api.data('worldwide') || { shapes: [], places: [] };
  const countries = new Map();   // cc -> {cc,name,lon,lat,ext,rings(bbox+rings in world units)}
  for (const sh of wd.shapes || []) { if (sh.kind !== 'country') continue;
    let best = null, ba = -1, polys = [];
    for (const r of sh.rings || []) { let a = 1e9, b = 1e9, c = -1e9, d = -1e9; const pts = r.map((v) => [wx(v[0]), wy(v[1])]); for (const v of pts) { if (v[0] < a) a = v[0]; if (v[0] > c) c = v[0]; if (v[1] < b) b = v[1]; if (v[1] > d) d = v[1]; }
      const ar = (c - a) * (d - b); polys.push({ bb: [a, b, c, d], pts }); if (ar > ba) { ba = ar; best = [a, b, c, d]; } }
    if (!best) continue; const lo = mercLon((best[0] + best[2]) / 2), la = mercLat((best[1] + best[3]) / 2), w = (best[2] - best[0]) * 360, hh = (best[3] - best[1]) * 360;   // width and height in degrees of longitude (Mercator: one scale)
    countries.set(sh.id, { cc: sh.id, name: sh.name, lon: lo, lat: la, w, hh, polys }); }
  const cityList = (wd.places || []).filter((p) => p.pr === 'city' || (p.pr === 'county' && p.n3)).map((p) => ({ id: p.id, name: p.name, cc: String(p.id).split('|')[0], lon: mercLon(wx(p.x)), lat: mercLat(wy(p.y)), n: 0, size: p.n || 0, county: p.pr === 'county' ? String(p.n3) : null }));   // size: the place file's own count (a metro's is large); county: a NUTS3 county the source names (no city)
  const countyIdx = new Map(); cityList.forEach((c, k) => { if (c.county) countyIdx.set(c.county, k); });
  const isCounty = (i) => !!(D.basisName && D.basisName[i] === 'nuts3_county');   // the place file's basis: placed only by its county
  // the located roles: each to its nearest city within CITY_KM (a one-degree grid keeps it cheap); the rest stay country-level in the pills
  const grid = new Map(); cityList.forEach((c, k) => { if (c.county) return; const g = Math.floor(c.lon) + ',' + Math.floor(c.lat); (grid.get(g) || grid.set(g, []).get(g)).push(k); });
  const roleCity = new Int32Array(N).fill(-1);
  const cityOfRoles = () => { roleCity.fill(-1); for (let i = 0; i < N; i++) { if (D.cat[i] !== 1) continue; const lo = D.lon[i], la = D.lat[i], gx = Math.floor(lo), gy = Math.floor(la); let bk = -1, bd = CITY_KM;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const k of grid.get((gx + dx) + ',' + (gy + dy)) || []) { const c = cityList[k]; if (c.cc !== D.cc[i]) continue; const d = kmBetween(lo, la, c.lon, c.lat); if (d < bd) { bd = d; bk = k; } }
    if (bk < 0 && isCounty(i) && D.n3code && D.n3code[i] && countyIdx.has(String(D.n3code[i]))) bk = countyIdx.get(String(D.n3code[i]));   // no city within reach: its county's own pill
    roleCity[i] = bk; } };
  cityOfRoles();
  const inEurope = (c) => c.lon >= EUROPE[0] && c.lon <= EUROPE[2] && c.lat >= EUROPE[1] && c.lat <= EUROPE[3];
  const countryAt = (lon, lat) => { const ne = api.neCountryAt ? api.neCountryAt(lon, lat) : null; if (ne && countries.has(ne)) return countries.get(ne);   // the Natural Earth outline where it is loaded
    const x = (lon + 180) / 360, r = lat * Math.PI / 180, y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
    for (const c of countries.values()) for (const p of c.polys) { const b = p.bb; if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue; let ins = false; const q = p.pts;
      for (let i = 0, j = q.length - 1; i < q.length; j = i++) if ((q[i][1] > y) !== (q[j][1] > y) && x < (q[j][0] - q[i][0]) * (y - q[i][1]) / (q[j][1] - q[i][1]) + q[i][0]) ins = !ins; if (ins) return c; }
    return null; };

  // a pin is drawn only where the employer has open roles placed in the pin's country (a site-table row for another company of the same name, 'Aero' in
  // Helsinki for a US company, would be a wrong point); the others stay in their city or country pill and are listed in state().pinsDropped for the geo pipeline
  const coCc = new Map(), coCcOf = () => { coCc.clear(); for (let i = 0; i < N; i++) { const sl = D.coName[D.co[i]]; let m = coCc.get(sl); if (!m) coCc.set(sl, m = { n: 0 }); m.n++; if (D.cc[i]) m[D.cc[i]] = (m[D.cc[i]] || 0) + 1; } }; coCcOf();
  const pinOk = (p) => { const m = coCc.get(p.slug), c = countryAt(p.lon, p.lat); if (c) p.cc = c.cc; return !!m && !!c && (m[c.cc] || 0) > 0; };

  // ---- the selection's counts (the field chips; PA.key changes with them)
  function recount() { const R = { cc: new Map(), city: new Int32Array(cityList.length), co: new Map(), world: { n: 0, e: new Set() }, europe: { n: 0, lo: 0, e: new Set() }, bav: { n: 0, e: new Set() }, none: 0, located: 0, st: new Map() };
    for (let i = 0; i < N; i++) { if (!D.sel[i]) continue; const cc = D.cc[i]; R.world.n++; R.world.e.add(D.co[i]); if (!cc) { R.none++; continue; }
      let o = R.cc.get(cc); if (!o) R.cc.set(cc, o = { n: 0, e: new Set(), lo: 0 }); o.n++; o.e.add(D.co[i]); const c = countries.get(cc); if (c && inEurope(c)) { R.europe.n++; R.europe.e.add(D.co[i]); }
      if (D.cat[i] === 1) { o.lo++; R.located++; if (c && inEurope(c)) R.europe.lo++; if (roleCity[i] >= 0) R.city[roleCity[i]]++; if (D.n3code && D.n3code[i] && String(D.n3code[i]).startsWith('DE2')) { R.bav.n++; R.bav.e.add(D.co[i]); } }
      if (cc === 'DE' && D.cat[i] === 1 && D.n3code && D.n3code[i]) { const sc = String(D.n3code[i]).slice(0, 3); let q = R.st.get(sc); if (!q) R.st.set(sc, q = { n: 0, lo: [], la: [] }); q.n++; q.lo.push(D.lon[i]); q.la.push(D.lat[i]); }
      const sl = D.coName[D.co[i]]; R.co.set(sl, (R.co.get(sl) || 0) + 1); }
    R.cityCo = new Map(); for (let i = 0; i < N; i++) { if (!D.sel[i] || roleCity[i] < 0) continue; let m = R.cityCo.get(roleCity[i]); if (!m) R.cityCo.set(roleCity[i], m = new Map()); m.set(D.co[i], (m.get(D.co[i]) || 0) + 1); }   // each city's employers (the hubs' anchor)
    return R; }

  // ---- hubs: the cities with open roles, folded into the metro they belong to (a suburb, a village with one big site, a second place of the same name),
  // so a pill names a real hub. Within hubKm (30 km zoomed out, less zoomed in) the largest place (the place file's own count) is the head and names the
  // hub (the pill shows the place and its count only). Counts are the sums, so nothing is lost.
  // the hubs of a count set at a merge radius: the radius in whole km, remembered per set (a fly renders every frame: the pairwise
  // merge ran each time, up to 200 ms a frame with the county places); places further apart in latitude than the radius are not compared
  const hubMemo = new WeakMap();
  function hubsOf(R, deg) { const km = hubKm(deg); let mm = hubMemo.get(R); if (!mm) hubMemo.set(R, (mm = new Map())); if (mm.has(km)) return mm.get(km); const hubs = hubsAt(R, km); mm.set(km, hubs); return hubs; }
  function hubsAt(R, km) { const on = []; cityList.forEach((c, k) => { if (R.city[k] > 0) on.push(k); });
    on.sort((a, b) => cityList[b].size - cityList[a].size || R.city[b] - R.city[a]); const used = new Set(), hubs = [];
    for (const k of on) { if (used.has(k)) continue; const h = cityList[k], mem = [k]; used.add(k);
      for (const j of on) { if (used.has(j)) continue; const c = cityList[j]; if (Math.abs(c.lat - h.lat) * 111.2 > Math.max(km, 120)) continue; if (c.cc === h.cc && (kmBetween(h.lon, h.lat, c.lon, c.lat) <= km || c.name === h.name && kmBetween(h.lon, h.lat, c.lon, c.lat) <= 120)) { mem.push(j); used.add(j); } }
      const n = mem.reduce((t, j) => t + R.city[j], 0), co = new Map(); for (const j of mem) for (const [ci, m] of R.cityCo.get(j) || []) co.set(ci, (co.get(ci) || 0) + m);
      const top = [...co].sort((a, b) => b[1] - a[1])[0], an0 = top && n >= 20 && top[1] >= 0.6 * n && api.coName ? api.coName(D.coName[top[0]]) : null, anchor = an0 && an0.length > 24 ? an0.slice(0, 23).replace(/[\s,.\-]+\S*$/, '') + '…' : an0;   // an anchor only for a real hub (20+ roles), its name short
      mem.sort((x, y) => R.city[y] - R.city[x]); hubs.push({ k, c: h, n, mem, own: R.city[k], name: h.name, anchor }); }   // the pill names the place only (an employer beside a place distracts); anchor kept for the list and checks
    return hubs; }

  // ---- pins and status (small files, read once; the status file only when a status is shown)
  const pinsP = fetch(api.dataUrl('side/company-pins.json')).then((r) => (r.ok ? r.json() : null)).then((j) => { const all = j && Array.isArray(j.pins) ? j.pins.filter((p) => p.precision === 'site' && p.verified === true && Number.isFinite(p.lat) && Number.isFinite(p.lon)) : []; S.pins = all.filter(pinOk); S.pinsDropped = all.filter((p) => !pinOk(p)).map((p) => p.slug); S.pinsWhy = all.filter((p) => !pinOk(p)).map((p) => { const m = coCc.get(p.slug), c = countryAt(p.lon, p.lat); return { slug: p.slug, name: p.name, lat: p.lat, lon: p.lon, pin_country: c ? c.cc : null, open_roles_in_board: m ? m.n : 0, role_countries: m ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'n').sort((x, y) => y[1] - x[1]).slice(0, 4)) : {}, reason: !m ? 'no open role in the public board' : !c ? 'pin point in no country shape' : 'no open role placed in the pin country' }; }); S.pinsAll = all.length; }).catch(() => {});
  const needStatus = () => { if (!S.statusP) S.statusP = fetch(api.dataUrl('side/company-status.json')).then((r) => (r.ok ? r.json() : null)).then((j) => { S.status = j && j.companies ? j.companies : {}; schedule(); }).catch(() => { S.status = {}; }); return S.statusP; };
  const statusText = (slug, n) => { const s = S.status && S.status[slug]; if (!s) return null;
    if (s.k === 'hiring') { const m = n > 0 ? n : s.n; return { k: 'hiring', t: de() ? `Stellen offen · ${m} ${m === 1 ? 'offene Stelle' : 'offene Stellen'}` : `Hiring · ${m} open ${m === 1 ? 'role' : 'roles'}` }; }
    return { k: s.k, t: de() ? s.de : s.en }; };

  // ---- the view
  // the level follows the span of the canvas's shorter side (deg is the span across the width): a wide, short canvas shows less than deg from top to bottom
  // a city pill flies to street level at the same density of points per pixel on every screen: a phone's narrow map needs a closer view,
  // or the company pins of a city all merge into count bubbles (390 px: 0 pins, 3 bubbles in Munich at 1.1 degrees)
  const cityDeg = (deg) => Math.min(1.1, Math.max(0.5, deg / 4)) * Math.min(1, Math.max(0.4, api.W() / 640));
  const level = (deg) => { const e = deg * Math.min(1, api.H() / Math.max(1, api.W())); return e < PIN_DEG ? 'pin' : deg > TIER_STATE_DEG ? 'country' : 'city'; };   // 'city' = the hub levels (see tierOf)
  const tierOf = (deg) => (deg > TIER_STATE_DEG ? 'country' : deg > TIER_COUNTY_DEG || !PA.detail ? 'state' : 'county');   // what the canvas shades (paTier in atlas.js)
  function region(R, ctr, deg) {   // the named set the header counts: worldwide, Europe, one country, Bavaria (located roles, NUTS1 DE2)
    const sid = api.scopeId ? api.scopeId() : '';   // the selected Where scope names the header while the view still shows it whole (Europe, Germany): it must not read Worldwide
    if (sid === 'europe' && deg > TIER_STATE_DEG) return { name: api.pick('Europe', 'Europa'), n: R.europe.n, lo: R.europe.lo, e: R.europe.e.size, set: 'europe' };
    if (sid === 'germany' && deg > TIER_STATE_DEG && deg < 95) { const o = R.cc.get('DE') || { n: 0, lo: 0, e: new Set() }; return { name: nameOf('DE', 'Germany'), n: o.n, lo: o.lo, e: o.e.size, set: 'country:DE' }; }
    if (deg >= 95) return { name: api.pick('Worldwide', 'Weltweit'), n: R.world.n, lo: R.located, none: R.none, e: R.world.e.size, set: 'all' };
    const c = countryAt(ctr[0], ctr[1]), ed = deg * Math.min(1, api.H() / Math.max(1, api.W()));   // the span of the shorter side
    if (deg > TIER_STATE_DEG || !c) { const inEu = ctr[0] >= EUROPE[0] && ctr[0] <= EUROPE[2] && ctr[1] >= EUROPE[1] && ctr[1] <= EUROPE[3]; if (inEu && ed >= 12 || (!c && inEu)) return { name: api.pick('Europe', 'Europa'), n: R.europe.n, lo: R.europe.lo, e: R.europe.e.size, set: 'europe' };
      if (!c) return { name: api.pick('Worldwide', 'Weltweit'), n: R.world.n, lo: R.located, none: R.none, e: R.world.e.size, set: 'all' }; }
    if (c.cc === 'DE' && ed < 7 && ctr[0] >= BAV[0] && ctr[0] <= BAV[2] && ctr[1] >= BAV[1] && ctr[1] <= BAV[3] && D.n3code) return { name: api.pick('Bavaria', 'Bayern'), n: R.bav.n, lo: R.bav.n, e: R.bav.e.size, set: 'bavaria', note: api.pick('roles with a place in Bavaria; roles known only as Germany are counted under Germany', 'Stellen mit Ort in Bayern; Stellen nur mit Land Deutschland zählen unter Deutschland') };
    const o = R.cc.get(c.cc) || { n: 0, lo: 0, e: new Set() }; return { name: nameOf(c.cc, c.name), n: o.n, lo: o.lo, e: o.e.size, set: 'country:' + c.cc }; }
  const dn = {}, nameOf = (cc, fb) => { try { const l = de() ? 'de' : 'en'; return (dn[l] || (dn[l] = new Intl.DisplayNames([l], { type: 'region' }))).of(cc) || fb || cc; } catch (e) { return fb || cc; } };
  
  const pool = new Map();   // key -> element
  let raf = 0; const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); };
  const sheetH = () => (panel.isConnected && panel.parentNode === stage && getComputedStyle(panel).position === 'absolute' ? panel.offsetHeight : 0);   // the phone sheet over the map
  layer.addEventListener('pointerdown', (e) => { const el = e.target.closest ? e.target.closest('button') : null; if (!el || !layer.contains(el) || !api.handOff) return; api.handOff(e, () => el.click()); });   // a press on a hub, name or pin moves or pinches the map like a press on the canvas; a clean tap clicks it
  layer.addEventListener('click', (ev) => { if (ev.detail > 0 && api.tapAt && performance.now() - api.tapAt() < 800) { ev.stopImmediatePropagation(); ev.preventDefault(); } }, true);   // the click that follows a handed-over tap is not a second tap
  const flyTo = (lon, lat, deg) => { const b = sheetH(); if (!b) return api.fly(lon, lat, deg);   // the place in the middle of the map above the sheet
    const y = Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) - (b / 2) * (deg * Math.PI / 180) / Math.max(1, api.W()); api.fly(lon, (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI, deg); };
  const flyDeg = (c) => Math.max(3.5, Math.min(24, Math.max((c.w || 8) * 1.25, (c.hh || 0) * 1.02 * api.W() / Math.max(1, api.H() - sheetH()))));   // the whole country in view: its width, or its height on a wide canvas
  function el(key, cls, tag = 'button') { let e = pool.get(key); if (!e) { e = document.createElement(tag); if (tag === 'button') e.type = 'button'; e.dataset.k = key; layer.appendChild(e); pool.set(key, e); } if (e.className !== cls) e.className = cls; e._used = true; return e; }
  const put = (e, x, y, html) => { if (e._h !== html) { e.innerHTML = html; e._h = html; } e.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`; };

  // ---- hubs: the scope's hubs, drawn as circles (area = open roles) with labels for the largest
  const cv2 = document.createElement('canvas').getContext('2d'), twM = new Map();
  const tw = (t, px) => { const k = px + '|' + t; let w = twM.get(k); if (w == null) { cv2.font = `600 ${px}px 'Hanken Grotesk',system-ui,sans-serif`; w = cv2.measureText(t).width; if (twM.size > 4000) twM.clear(); twM.set(k, w); } return w; };
  const lbW = (t, fs) => Math.min(150, Math.max(...wrap2(t).split('<br>').map((s) => tw(s.replace(/&(amp|lt|gt|quot);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }[m])), fs))) + 14);
  // German page: the place file names cities in English (Munich); the few with a German exonym get it
  const DE_EXO = { Munich: 'München', Cologne: 'Köln', Nuremberg: 'Nürnberg', Hanover: 'Hannover', Brunswick: 'Braunschweig', Vienna: 'Wien', Zurich: 'Zürich', Geneva: 'Genf', Milan: 'Mailand', Rome: 'Rom', Prague: 'Prag', Warsaw: 'Warschau', Brussels: 'Brüssel', Lisbon: 'Lissabon', Copenhagen: 'Kopenhagen', Gothenburg: 'Göteborg', Venice: 'Venedig', Naples: 'Neapel', Florence: 'Florenz', Moscow: 'Moskau', Athens: 'Athen', Bucharest: 'Bukarest', Belgrade: 'Belgrad', Kyiv: 'Kiew', Cracow: 'Krakau', Krakow: 'Krakau' };
  const placeName = (n) => (de() && DE_EXO[n]) || n;
  const hubName = (h) => (h.mem.length > 1 && h.n - h.own >= 0.1 * h.n ? api.pick(`${h.name} area`, `Raum ${placeName(h.name)}`) : placeName(h.name));   // merged places: "Munich area"
  const onMap = (lon, lat, m = 30, cc) => { const [x, y] = api.project(lon, lat, cc); return x >= -m && y >= -m && x <= api.W() + m && y <= api.H() + m; };
  // the hubs of the selected scope: a country (its own hubs only), Bavaria (the German hubs on the map: Ulm and Stuttgart belong to the same labour market), Europe, worldwide
  function regionHubs(R, deg, rg) { const all = hubsOf(R, deg), cc = rg.set.startsWith('country:') ? rg.set.slice(8) : null;
    const ins = (h) => rg.set === 'all' || (rg.set === 'europe' ? inEurope(h.c) : rg.set === 'bavaria' ? h.c.cc === 'DE' : h.c.cc === cc);
    const HR = all.filter((h) => ins(h) && (rg.set !== 'bavaria' || onMap(h.c.lon, h.c.lat, 30, h.c.cc)));
    HR.out = rg.set === 'all' ? [] : all.filter((h) => !ins(h) && onMap(h.c.lon, h.c.lat, 10, h.c.cc)).slice(0, 150);   // other countries in view: a faint dot with a name on hover, no label
    return HR; }
  function drawHubs(HR, rg, deg, Wd, Hd, fits, mark, mk) {
    const hubDots = [], dts = api.dots ? api.dots() : [], fitsReg = (x, y, w, h) => !dts.concat(hubDots).some((d) => d[0] + d[2] > x && d[0] - d[2] < x + w && d[1] + d[2] > y && d[1] - d[2] < y + h) && fits(x, y, w, h);   // a state name keeps clear of the company dots of the last paint
    const o = { drawn: [], labels: 0, dots: 0, sum: 0, inView: 0, labelSum: 0, hidden: 0, over: 0 }, vis = [];
    for (const h of HR) { o.sum += h.n; const [x, y] = api.project(h.c.lon, h.c.lat, h.c.cc); if (x < -30 || y < -30 || x > Wd + 30 || y > Hd + 30) continue; vis.push({ h, x, y, n: h.n }); o.inView += h.n; }
    vis.sort((a, b) => b.n - a.n); const maxN = Math.max(150, vis.length ? vis[0].n : 0);
    const budget0 = deg >= 15 ? 18 : deg >= 8 ? 16 : deg >= 4 ? 14 : deg >= 2 ? 22 : deg >= 1 ? 34 : 70, budget = Wd < 600 ? (deg >= 4 ? 6 : 8) : budget0, minN = deg >= 2 ? Math.max(5, Math.ceil(0.003 * o.inView)) : deg >= 0.6 ? 2 : 1;
    const phone = Wd < 600, rMax = S.dense ? (phone ? 7 : 9) : phone ? 17 : 26, rMin = 3.5, kk = rMax / Math.sqrt(maxN), CAP = 400, unit = api.pick('open roles', 'offene Stellen');
    const circles = [];
    for (const h of HR.out || []) { const [x, y] = api.project(h.c.lon, h.c.lat, h.c.cc), e = mk('o:' + h.c.id, 'gp-hub gp-out'), lab = `${hubName(h)}, ${nameOf(h.c.cc)}: ${fmt(h.n, de())} ${unit}`;
      if (e._lab !== lab) { e.setAttribute('aria-label', lab); e.title = lab; e._lab = lab; } if (e._r !== 3) { e.style.width = e.style.height = '6px'; e._r = 3; } e.style.zIndex = '10'; put(e, x - 3, y - 3, '');
      if (e._hk !== h.c.id) { e._hk = h.c.id; e.onclick = () => flyTo(h.c.lon, h.c.lat, cityDeg(api.deg())); } o.outDots = (o.outDots || 0) + 1; }
    for (const q of vis) { if (circles.length >= CAP) { o.over++; continue; } const h = q.h, r = Math.max(rMin, Math.min(rMax, kk * Math.sqrt(q.n))), nm = hubName(h), num = fmt(q.n, de());
      let lb = null;
      if (o.labels < budget && q.n >= minN) { const fs = Math.round(12 * (1 + 0.3 * Math.sqrt(q.n / maxN)) * 10) / 10, w = phone ? lbW(nm, fs) + (S.dense ? tw(num, fs) + 4 : 0) : tw(nm + ' ' + num, fs) + 14, hh = Math.round(fs + 7);   // w: the label as drawn (its name, one or two lines, plus its padding): on a phone the box used to include the count, which the label does not show, and a label to the left of its hub sat that much too far away (wide screens keep the old box)
        for (const [dx, dy] of [[r + 3, -hh / 2], [-r - 3 - w, -hh / 2], [-w / 2, -r - 3 - hh], [-w / 2, r + 3]]) { if (fits(q.x + dx, q.y + dy, w, hh)) { lb = { fs, w, hh, dx, dy }; break; } }
        if (lb) { mark(q.x + lb.dx, q.y + lb.dy, lb.w, lb.hh); mark(q.x - r, q.y - r, 2 * r, 2 * r); o.labels++; o.labelSum += q.n; }
        else o.hidden++; }
      if (!lb) hubDots.push([q.x, q.y, r + 1]);   // a hub dot without a name keeps the state names off it
      circles.push({ q, r, nm, num, lb }); }
    for (const c of circles) { const { q, r, nm, num, lb } = c, h = q.h, e = mk('y:' + h.c.id, 'gp-hub' + (lb ? ' gp-lab' : ' gp-dot2'));
      const lab = `${nm}: ${fmt(q.n, de())} ${unit}`; if (e._lab !== lab) { e.setAttribute('aria-label', lab); e.title = lab; e._lab = lab; }
      if (e._r !== r) { e.style.width = e.style.height = 2 * r + 'px'; e._r = r; } e.style.zIndex = String((lb ? 60 : 20) - Math.round(r));
      put(e, q.x - r, q.y - r, lb ? `<span class="gp-lb" style="left:${Math.round(lb.dx + r)}px;top:${Math.round(lb.dy + r)}px;font-size:${lb.fs}px;height:${lb.hh - 3}px;line-height:${lb.hh - 3}px">${wrap2(nm)}${S.dense ? ' <b>' + num + '</b>' : ''}</span>` : '');
      if (e._hk !== h.c.id) { e._hk = h.c.id; e.onclick = () => flyTo(h.c.lon, h.c.lat, cityDeg(api.deg())); }
      if (lb) o.drawn.push({ kind: 'city', key: 'y:' + h.c.id, n: q.n, name: nm }); else { o.dots++; o.drawn.push({ kind: 'dot', key: 'y:' + h.c.id, n: q.n, name: nm }); } }
    // the region context: the German states the canvas shades between 25 and 8.9 degrees, named where the view has room
    if (S.tier === 'state' && rg.set === 'country:DE' && S.rec) for (const [sc, q] of S.rec.st) { const nm = DE_STATES[sc]; if (!nm || q.n < 20) continue;
      if (!q.c) { const m = (a) => { a.sort((x, y) => x - y); return (a[Math.floor(a.length * 0.03)] + a[Math.min(a.length - 1, Math.floor(a.length * 0.97))]) / 2; }; q.c = [m(q.lo.slice()), m(q.la.slice())]; }
      const [x, y] = api.project(q.c[0], q.c[1], 'DE'), name = api.pick(nm[0], nm[1]), num = fmt(q.n, de()), w = (name.length + num.length + 1) * 6.95 + 16, hh = 18; const X = x - w / 2, Y = y - hh / 2;
      if (!fitsReg(X, Y, w, hh)) continue; mark(X, Y, w, hh); const e = mk('s:' + sc, 'gp-reg'); e.setAttribute('aria-label', `${name}: ${num} ${api.pick('open roles with a place', 'offene Stellen mit Ort')}`);
      put(e, X, Y, wrap2(name)); e.onclick = () => flyTo(q.c[0], q.c[1], 6); o.drawn.push({ kind: 'region', key: 's:' + sc, n: q.n, name }); }
    if (S.tier === 'state' && api.regions) { const rcc = rg.set.startsWith('country:') ? rg.set.slice(8) : null, U = 1e6;
      const regs = api.regions().filter((r) => r.n >= 3 && (rg.set === 'all' || (rcc ? r.cc === rcc : rg.set === 'europe' ? countries.has(r.cc) && inEurope(countries.get(r.cc)) : false))).sort((a, b) => b.n - a.n);
      let nl = 0; for (const r of regs) { if (nl >= 16) break; const lon = mercLon(r.mx), lat = mercLat(r.my); if (!onMap(lon, lat, 0, r.cc)) continue;
        const name = de() ? r.de || r.name : r.name, num = fmt(r.n, de()), w = (name.length + num.length + 1) * 6.95 + 16, hh = 18, [x, y] = api.project(lon, lat, r.cc), X = x - w / 2, Y = y - hh / 2;
        if (!fitsReg(X, Y, w, hh)) continue; mark(X, Y, w, hh); nl++; const e = mk('r:' + r.id, 'gp-reg'); e.setAttribute('aria-label', `${name}: ${num} ${api.pick('open roles with a place', 'offene Stellen mit Ort')}`);
        const fd = Math.max(1.5, Math.min(12, (r.bb[2] - r.bb[0]) / U * 360 * 1.4));
        put(e, X, Y, wrap2(name)); e.onclick = () => flyTo(lon, lat, fd); o.drawn.push({ kind: 'region', key: 'r:' + r.id, n: r.n, name, cc: r.cc }); } }
    return o; }

  function render() {
    if (!S.on) return; S.renders = (S.renders || 0) + 1; const Wd = api.W(), Hd = api.H(), deg = api.deg(), ctr = api.center(); S.deg = deg;
    const gen = api.neGen ? api.neGen() : 0; if (S.gen !== gen) { S.gen = gen; cityOfRoles(); coCcOf(); S.rec = null; }   // the Natural Earth detail moved points or changed their country
    if (!S.rec || S.key !== api.selKey()) { S.key = api.selKey(); S.rec = recount(); }
    const R = S.rec, lv = level(deg), boxes = [], drawn = []; let pillSum = 0, hidden = 0; S.level = lv; S.tier = tierOf(deg);
    const co = !!(api.viewMode && api.viewMode() === 'co'); S.view = co ? 'co' : 'areas'; S.dense = !!(api.dense && api.dense() && !co); layer.classList.toggle('gp-dense', S.dense);   // the companies view: the canvas draws the company dots; no hubs, pills or pins (the header and the list stay)
    for (const e of pool.values()) e._used = false;
    const fits = (x, y, w, h) => x >= 4 && y >= 4 && x + w <= Wd - 4 && y + h <= Hd - 4 && !boxes.some((b) => x < b[2] && x + w > b[0] && y < b[3] && y + h > b[1]);
    const mark = (x, y, w, h) => boxes.push([x - 2, y - 2, x + w + 2, y + h + 2]);
    const items = []; if (Wd > 600) boxes.push([Wd - 52, 0, Wd, 190]);
       // the zoom buttons
    const sh = sheetH(); if (sh) boxes.push([-1e4, Hd - sh - 4, 1e4, 1e4]);   // the phone sheet
    const rg = region(R, ctr, deg); let HR = [], hubStat = { labels: 0, dots: 0, sum: 0, inView: 0 };
    if (lv === 'country') for (const [cc, o] of R.cc) { const c = countries.get(cc); if (!c || !o.n) { continue; }
      items.push({ k: 'c:' + cc, cls: 'gp-pill gp-country', n: o.n, name: nameOf(cc, c.name), cc, lon: c.lon, lat: c.lat, deg: flyDeg(c) });
    }
    if (lv !== 'country') HR = regionHubs(R, deg, rg);
    items.sort((a, b) => b.n - a.n);
    // pins first (they sit on their site), then the pills that still fit; a pill hidden for room stays in the list
    const pins = [];
    if (lv === 'pin' && !co) for (const p of S.pins) { const n = R.co.get(p.slug) || 0; if (!n && S.hn) continue; pins.push({ p, n }); }
    pins.sort((a, b) => (b.n > 0) - (a.n > 0) || b.n - a.n);
    const pinSize = S.logos ? 36 : 14;
    // pins that would overlap become one count bubble (companies), which splits when the view zooms in
    const cl = [], gap = pinSize + 8;
    for (const q of pins) { const [x, y] = api.project(q.p.lon, q.p.lat, q.p.cc); if (x < -40 || y < -40 || x > Wd + 40 || y > Hd + 40) continue; const c = cl.find((o) => Math.hypot(o.x - x, o.y - y) < gap);
      if (c) { c.m.push(q); c.x += (x - c.x) / c.m.length; c.y += (y - c.y) / c.m.length; } else cl.push({ x, y, m: [q] }); }
    for (const c of cl) {
      if (c.m.length > 1) { const X = c.x - 19, Y = c.y - 19; if (!fits(X, Y, 38, 38)) { hidden++; continue; } mark(X, Y, 38, 38); const lon = c.m.reduce((t, q) => t + q.p.lon, 0) / c.m.length, lat = c.m.reduce((t, q) => t + q.p.lat, 0) / c.m.length;
        const e = el('b:' + c.m.map((q) => q.p.slug).sort().join(',').slice(0, 80), 'gp-pin gp-bub'); e.setAttribute('aria-label', api.pick(`${c.m.length} companies, zoom in`, `${c.m.length} Firmen, hineinzoomen`)); e.title = c.m.slice(0, 6).map((q) => q.p.name).join(', ') + (c.m.length > 6 ? ', …' : ''); put(e, X, Y, `<b>${c.m.length}</b>`); e.onclick = () => api.fly(lon, lat, Math.max(0.004, api.deg() / 3.5)); drawn.push({ kind: 'cluster', n: c.m.length }); continue; }
      const { p, n } = c.m[0], x = c.x, y = c.y, X = x - pinSize / 2, Y = y - pinSize / 2; if (!fits(X, Y, pinSize, pinSize)) { hidden++; continue; } mark(X, Y, pinSize, pinSize);
      const e = el('p:' + p.slug, 'gp-pin' + (S.logos ? '' : ' gp-dot') + (n ? '' : ' gp-off') + (S.pin === p.slug ? ' gp-sel' : '')); e.setAttribute('aria-label', `${p.name}${n ? ' · ' + n : ''}`); e.title = p.name + (n ? ` · ${n} ${api.pick(n === 1 ? 'open role' : 'open roles', n === 1 ? 'offene Stelle' : 'offene Stellen')}` : ` · ${api.pick('no open roles', 'keine offenen Stellen')}`);
      { const d = n >= 20 ? 12 : n >= 5 ? 10 : 8, col = api.coColor ? api.coColor(p.slug) : null; e.style.width = e.style.height = d + 'px'; e.style.boxShadow = 'none'; e.style.border = '1px solid rgba(5,6,12,.8)'; if (col) e.style.background = col; e.style.opacity = n ? '' : '.55'; }
      put(e, X, Y, ''); e._pin = { p, n }; e.onclick = () => openCard(p, n, x, y); drawn.push({ kind: 'pin', slug: p.slug, n, cc: p.cc || null }); }
    if (lv !== 'country' && !co) hubStat = drawHubs(HR, rg, deg, Wd, Hd, fits, mark, (k, cls) => el(k, cls));
    hidden += hubStat.hidden || 0;
    for (const it of co ? [] : items) { const [x, y] = api.project(it.lon, it.lat, it.cc), w = 26 + it.name.length * 6.6 + String(it.n).length * 8 + (it.cc ? 22 : 0), h = it.cc ? 26 : 24; let X = x - w / 2, Y = y - h / 2, ok = fits(X, Y, w, h);
      if (!ok && lv === 'pin') for (const [ox, oy] of [[0, -h - 22], [0, h + 22], [-w / 2 - 22, 0], [w / 2 + 22, 0]]) { if (fits(X + ox, Y + oy, w, h)) { X += ox; Y += oy; ok = true; break; } }   // beside the pins on its site
      if (!ok) { hidden++; continue; } mark(X, Y, w, h); pillSum += it.n;
      const e = el(it.k, it.cls); e.setAttribute('aria-label', `${it.name}, ${fmt(it.n, de())} ${api.pick('open roles', 'offene Stellen')}`);
      put(e, X, Y, `${it.cc ? `<span class="gp-cc">${esc(it.cc)}</span>` : ''}<span class="gp-nm">${esc(it.name)}</span><b>${fmt(it.n, de())}</b>`); e.onclick = () => flyTo(it.lon, it.lat, it.deg); drawn.push({ kind: it.cc ? 'country' : 'city', key: it.k, n: it.n }); }
    for (const [k, e] of pool) if (!e._used) { e.remove(); pool.delete(k); }
    if (S.card) positionCard();
    S.drawn = drawn.concat(hubStat.drawn || []); S.pillSum = pillSum + (hubStat.labelSum || 0); S.hidden = hidden; S.hub = hubStat;
    header(R, ctr, deg, lv, items, pins, HR, rg);
    syncHash();
  }

  // the region's own roles, counted once per selection: P.n = P.ccN (every role with a country) + P.none; P.n = P.cityN (a real place, nearest city in its own country)
  // + P.noCity (a real place but no city within reach) + P.countryOnly + P.none. The header, the list rows and the check all read these.
  function partsOf(rg) { const k = rg.set + '|' + S.key; if (S.pk === k) return S.pv;
    const P = { n: 0, located: 0, atCounty: 0, withCity: 0, noCity: 0, countryOnly: 0, none: 0, e: new Set(), ccN: new Map(), cityN: new Map() };
    for (let i = 0; i < N; i++) { if (!D.sel[i]) continue; const cc = D.cc[i]; let inR;
      if (rg.set === 'all') inR = true; else if (rg.set === 'europe') { const c = countries.get(cc); inR = !!c && inEurope(c); }
      else if (rg.set === 'bavaria') inR = D.cat[i] === 1 && !!D.n3code && !!D.n3code[i] && String(D.n3code[i]).startsWith('DE2'); else inR = cc === rg.set.slice(8);
      if (!inR) continue; P.n++; P.e.add(D.co[i]);
      if (!cc) P.none++; else if (D.cat[i] === 1) { P.located++; if (isCounty(i)) P.atCounty++; if (roleCity[i] >= 0) { P.withCity++; P.cityN.set(roleCity[i], (P.cityN.get(roleCity[i]) || 0) + 1); } else P.noCity++; } else if (D.cat[i] === 2) P.countryOnly++; if (cc) P.ccN.set(cc, (P.ccN.get(cc) || 0) + 1); }
    S.pk = k; S.pv = P; return P; }

  // a long label breaks once, at the most balanced natural point (after "&" or a comma first); never three lines
  const wrap2 = (t) => { t = String(t); if (t.length <= 15) return esc(t); let best = -1, bs = 1e9;
    for (let i = 3; i < t.length - 3; i++) { if (t[i] !== ' ') continue; const a = t.slice(0, i).trim(), b = t.slice(i).trim(); if (!a || !b) continue; const sc = Math.abs(a.length - b.length) - (/[&,]$/.test(a) ? 2.5 : 0); if (sc < bs) { bs = sc; best = i; } }
    return best < 0 ? esc(t) : esc(t.slice(0, best).trim()) + '<br>' + esc(t.slice(best).trim()); };
  function header(R, ctr, deg, lv, items, pins, HR, rgIn) {
    const rg = rgIn || region(R, ctr, deg), f = (n) => fmt(n, de()), P = partsOf(rg), hubSum = HR.reduce((t, h) => t + h.n, 0), cross = rg.set === 'bavaria' ? Math.max(0, hubSum - P.withCity) : 0;
    rg.n = P.n; rg.e = P.e.size; S.region = rg; S.parts = { n: P.n, located: P.located, atCity: P.located - P.atCounty, atCounty: P.atCounty, withCity: P.withCity, noCity: P.noCity, countryOnly: P.countryOnly, none: P.none, ccSum: [...P.ccN.values()].reduce((t, v) => t + v, 0), citySum: [...P.cityN.values()].reduce((t, v) => t + v, 0) };
    $t.textContent = `${rg.name} · ${f(rg.n)} ${api.pick(rg.n === 1 ? 'role' : 'roles', rg.n === 1 ? 'Stelle' : 'Stellen')} · ${f(rg.e)} ${api.pick(rg.e === 1 ? 'employer' : 'employers', 'Arbeitgeber')}`;
    $s.innerHTML = rg.set === 'bavaria' ? esc(api.pick(`${f(rg.n)} open roles with a place in Bavaria (NUTS region DE2). Roles known only as Germany count under Germany.` + (lv === 'country' ? '' : ` The hubs on the map and in the list (${f(hubSum)} roles) also count places just across the state border, such as Ulm or Stuttgart${cross ? ` (${f(cross)} roles beyond the Bavarian ones)` : ''}.`), `${f(rg.n)} offene Stellen mit Ort in Bayern (NUTS-Region DE2). Stellen nur mit Land Deutschland zählen unter Deutschland.` + (lv === 'country' ? '' : ` Die Knoten auf der Karte und in der Liste (${f(hubSum)} Stellen) zählen auch Orte knapp hinter der Landesgrenze, etwa Ulm oder Stuttgart${cross ? ` (${f(cross)} Stellen zusätzlich zu den bayerischen)` : ''}.`))) 
      : esc(api.pick(`${f(P.n)} open roles in the public board: ${f(P.located)} with a place on the map${P.atCounty ? ` (${f(P.located - P.atCounty)} at city level, ${f(P.atCounty)} at county level)` : ''}, ${f(P.countryOnly)} known by country only${P.none ? `, ${f(P.none)} without a place` : ''}.` +
          (lv === 'country' ? ' Country pills count every role of their country.' : ` Circles are hubs (nearby places merged, area = open roles); the list has the same hubs and numbers (${f(hubSum)} roles at a hub); the rest are rows below them.`),
        `${f(P.n)} offene Stellen im öffentlichen Board: ${f(P.located)} mit Ort auf der Karte${P.atCounty ? ` (${f(P.located - P.atCounty)} auf Stadtebene, ${f(P.atCounty)} auf Kreisebene)` : ''}, ${f(P.countryOnly)} nur mit Land${P.none ? `, ${f(P.none)} ohne Ort` : ''}.` +
          (lv === 'country' ? ' Länder-Pillen zählen alle Stellen ihres Landes.' : ` Kreise sind Knoten (nahe Orte zusammengefasst, Fläche = offene Stellen); die Liste hat dieselben Knoten und Zahlen (${f(hubSum)} Stellen an einem Knoten); der Rest steht als Zeilen darunter.`)));
    S.hubSum = hubSum; S.cross = cross;
    // the list: the region's places at this level, biggest first, then what is not at a place (so the rows add up to the header); the pinned companies are a group of their own
    const rows = [], info = []; S.hubRest = 0; S.hubRestN = 0;
    if (lv === 'country') { for (const [cc, n] of P.ccN) { const c = countries.get(cc); rows.push({ n, name: nameOf(cc, c && c.name), sub: '', lon: c && c.lon, lat: c && c.lat, deg: c ? flyDeg(c) : 6 }); }
      if (P.none) info.push({ n: P.none, name: api.pick('No country given', 'Ohne Länderangabe') }); }
    else { const sorted = HR.slice().sort((x, y) => y.n - x.n); S.hubRows = sorted.length;
      for (const h of sorted.slice(0, 80)) { const nm = h.mem.slice(0, 4).map((j) => cityList[j].name).join(', ') + (h.mem.length > 4 ? ', …' : '');
        rows.push({ n: h.n, name: hubName(h), sub: h.mem.length > 1 ? api.pick(`${h.mem.length} places merged: ${nm}`, `${h.mem.length} Orte zusammengefasst: ${nm}`) : h.c.county ? api.pick(`county · ${nameOf(h.c.cc)}`, `Kreis · ${nameOf(h.c.cc)}`) : nameOf(h.c.cc), lon: h.c.lon, lat: h.c.lat, deg: cityDeg(api.deg()) }); }
      S.hubRest = sorted.slice(80).reduce((t, h) => t + h.n, 0); S.hubRestN = Math.max(0, sorted.length - 80);
      if (P.noCity) info.push({ n: P.noCity, name: api.pick('Other places (no city within 40 km)', 'Andere Orte (keine Stadt im Umkreis von 40 km)') });
      if (P.countryOnly) info.push({ n: P.countryOnly, name: api.pick('Known by country only (no city)', 'Nur mit Land bekannt (ohne Stadt)') });
      if (P.none) info.push({ n: P.none, name: api.pick('Without a place', 'Ohne Ort') }); }
    rows.sort((a, b) => b.n - a.n); S.listSum = rows.reduce((t, r) => t + r.n, 0) + S.hubRest + info.reduce((t, r) => t + r.n, 0); S.listN = rows.length + S.hubRestN;
    const inView = (lon, lat) => { const [x, y] = api.project(lon, lat); return x >= -20 && y >= -20 && x <= api.W() + 20 && y <= api.H() + 20; };
    const pinRows = lv === 'pin' ? pins.filter(({ p }) => inView(p.lon, p.lat)).map(({ p, n }) => ({ n, name: p.name, lon: p.lon, lat: p.lat, pin: p })) : [];
    const top = rows.slice(0, 80), key = lv + '|' + rg.set + '|' + S.hubRestN + '|' + top.map((r) => r.name + r.n).join(',') + '|' + info.map((r) => r.n).join(',') + '|' + pinRows.map((r) => r.name + r.n).join(',');
    if (S.listKey !== key) { S.listKey = key; $l.innerHTML = '';
      const head = (t) => { const li = document.createElement('li'); li.className = 'gp-gh'; li.textContent = t; $l.appendChild(li); };
      const add = (r) => { const li = document.createElement('li'), b = document.createElement(r.lon == null && !r.pin ? 'div' : 'button'); if (b.tagName === 'BUTTON') b.type = 'button'; b.className = 'gp-row';
        b.innerHTML = `${r.pin ? api.coLogo(r.pin.slug, r.pin.name) : ''}<span class="gp-rn">${esc(r.name)}${r.sub ? `<span class="gp-rs">${esc(r.sub)}</span>` : ''}</span><b>${f(r.n)}</b>${r.pin ? `<span class="gp-tot">${esc(api.pick('total', 'gesamt'))}</span>` : ''}`;
        if (b.tagName === 'BUTTON') b.onclick = () => { if (r.pin) { api.fly(r.lon, r.lat, 0.08); setTimeout(() => { const [x, y] = api.project(r.lon, r.lat); openCard(r.pin, r.n, x, y); }, 700); } else flyTo(r.lon, r.lat, r.deg); };
        li.appendChild(b); $l.appendChild(li); };
      if (pinRows.length) { head(api.pick('Companies with a verified site (all their open roles)', 'Firmen mit geprüftem Standort (alle ihre offenen Stellen)')); pinRows.forEach(add); head(api.pick(lv === 'country' ? 'Countries' : 'Places', lv === 'country' ? 'Länder' : 'Orte')); }
      if (rg.set === 'bavaria' && lv !== 'country' && cross > 0) head(api.pick('Hubs in view: Bavaria and places just across its border', 'Knoten im Blick: Bayern und Orte knapp hinter der Landesgrenze'));
      top.forEach(add); if (rows.length > top.length || S.hubRestN) { const more = rows.length - top.length + S.hubRestN, li = document.createElement('li'); li.className = 'gp-gh'; li.textContent = api.pick(`+ ${more} more ${lv === 'country' ? 'countries' : 'hubs'} with fewer roles (${f(S.hubRest)} roles)`, `+ ${more} weitere ${lv === 'country' ? 'Länder' : 'Knoten'} mit weniger Stellen (${f(S.hubRest)} Stellen)`); $l.appendChild(li); }
      info.forEach(add); }
    const hb = S.hub || {}, nl = (S.drawn || []).filter((d) => d.kind === 'city' || d.kind === 'country').length;
    $mf.textContent = api.pick(`${f(nl)} labelled ${lv === 'country' ? 'countries' : 'hubs'}${hb.dots ? `, ${f(hb.dots)} smaller hubs as unlabelled dots (hover or focus for the name)` : ''}${S.hidden ? `, ${f(S.hidden)} more kept off the map for room (all are in the list)` : ''}. Circle area = open roles. Pins mark verified exact sites only and show a company's open roles in all; every other employer stays in its hub's number.`,
      `${f(nl)} ${lv === 'country' ? 'Länder' : 'Knoten'} beschriftet${hb.dots ? `, ${f(hb.dots)} kleinere Knoten als Punkte ohne Beschriftung (Name per Hover oder Fokus)` : ''}${S.hidden ? `, ${f(S.hidden)} weitere aus Platzgründen nur in der Liste` : ''}. Kreisfläche = offene Stellen. Pins zeigen nur geprüfte genaue Standorte und alle offenen Stellen der Firma; jeder andere Arbeitgeber steht in der Zahl seines Knotens.`);
    if (S.dense) $mf.textContent = api.pick('Map: each dot is a company location (headquarters or branch), in the colour of its domain; larger with more open roles, small without; companies on one spot fan out. A field chosen above keeps the others as faint grey dots. Area names carry their open roles; the list counts open roles by place.', 'Karte: jeder Punkt ist ein Firmenstandort (Sitz oder Niederlassung), in der Farbe seiner Domäne; größer mit mehr offenen Stellen, klein ohne; Firmen am selben Ort fächern sich auf. Ein oben gewähltes Fachgebiet lässt die übrigen als blasse graue Punkte stehen. Gebietsnamen tragen ihre offenen Stellen; die Liste zählt offene Stellen nach Ort.');
    else if (S.view === 'co') $mf.textContent = api.pick('Companies view: each dot on the map is a company location (headquarters or branch) in the colour chosen under Colour; overlapping dots are one circle with their number, which splits as you zoom in. The list counts open roles by place.', 'Firmenansicht: jeder Punkt auf der Karte ist ein Firmenstandort (Sitz oder Niederlassung) in der unter Farbe gewählten Farbe; überlappende Punkte sind ein Kreis mit ihrer Zahl, der beim Hineinzoomen zerfällt. Die Liste zählt offene Stellen nach Ort.');
    if (mq.matches) panel.style.height = api.H() + 'px'; else { const sc = stage.querySelector('.atlas-scrub:not([hidden])'); panel.style.bottom = (sc ? sc.offsetHeight : 0) + 'px'; }
  }

  // ---- the company card
  function openCard(p, n, x, y) { if (!mq.matches) { panel.classList.remove('gp-open'); sync(); } S.pin = p.slug; S.card = { p, n }; needStatus().then(() => { if (S.card && S.card.p === p) fillCard(); }); fillCard(); schedule(); }
  function fillCard() { const { p, n } = S.card, s = statusText(p.slug, n), link = api.companyLink(p.slug), cat = `atlas-companies.html#company=${encodeURIComponent(p.slug)}`;
    const roles = n > 0 ? `${f(n)} ${api.pick(n === 1 ? 'open role' : 'open roles', n === 1 ? 'offene Stelle' : 'offene Stellen')} →` : '';
    card.innerHTML = `<button type="button" class="gp-x" aria-label="${esc(api.pick('Close', 'Schließen'))}">×</button><div class="gp-ch">${api.coLogo(p.slug, p.name)}<span class="gp-cn">${esc(p.name)}</span></div>`
      + (s ? `<div class="gp-st${s.k === 'hiring' ? ' gp-hire' : ''}">${esc(s.t)}</div>` : '')
      + `<div class="gp-links">${roles ? (link ? `<a href="${esc(link)}">${esc(roles)}</a>` : `<span>${esc(roles)}</span>`) : ''}${link && !roles ? `<a href="${esc(link)}">${esc(api.pick('Company page', 'Firmenseite'))}</a>` : ''}<a href="${esc(cat)}">${esc(api.pick('Show in the company atlas', 'Im Firmen-Atlas zeigen'))}</a></div>`;
    card.hidden = false; card.querySelector('.gp-x').onclick = closeCard; positionCard(); }
  const f = (n) => fmt(n, de());
  function positionCard() { if (!S.card) return; const [x, y] = api.project(S.card.p.lon, S.card.p.lat, S.card.p.cc), Wd = api.W(), Hd = api.H(), w = card.offsetWidth || 260, h = card.offsetHeight || 120;
    if (Wd < 600) { card.style.left = '8px'; card.style.top = '8px'; return; }   // a phone: the card at the top, the pin stays in sight below it
    let cx = x + 26, cy = y - h / 2; if (cx + w > Wd - 8) cx = x - 26 - w; cx = Math.max(8, cx); cy = Math.max(8, Math.min(Hd - h - 8, cy)); card.style.left = cx + 'px'; card.style.top = cy + 'px'; }
  function closeCard() { S.card = null; S.pin = null; card.hidden = true; schedule(); }
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.card) closeCard(); });

  // ---- toggles
  function sync() { $hn.setAttribute('aria-pressed', String(S.hn)); const open = panel.classList.contains('gp-open'); $g.setAttribute('aria-expanded', String(open)); if (!mq.matches) panel.style.height = ''; }
  $hn.onclick = () => { S.hn = !S.hn; sync(); if (!S.hn) needStatus(); schedule(); };
  $g.onclick = () => { panel.classList.toggle('gp-open'); sync(); };

  // ---- the address: #v=lat,lon,deg&f=<chips>&hn=0&logos=0&pin=<slug>
  const chips = () => [...document.querySelectorAll('#atlas-fields button[aria-pressed="true"]')].map((b) => b.dataset.f).filter(Boolean);
  const OWN_H = ['v', 'f', 'm', 'hn', 'logos', 'pin'];   // the other keys of the address (a site module's #group=, #c=, #site=) are kept as they are
  function syncHash() { if (!S.hashApplied || S.ht) return; S.ht = setTimeout(() => { S.ht = 0; const c = api.center(), q = [...new URLSearchParams(location.hash.slice(1))].filter(([k]) => !OWN_H.includes(k)).map(([k, v]) => k + '=' + encodeURIComponent(v)); q.push(`v=${c[1].toFixed(3)},${c[0].toFixed(3)},${(+api.deg().toPrecision(3))}`); const fs = chips(); for (const x of fs) q.push('f=' + encodeURIComponent(x));
      { const raw = api.viewRaw ? api.viewRaw() : S.view; if (raw === 'areas') q.push('m=areas'); } if (!S.hn) q.push('hn=0'); if (S.pin) q.push('pin=' + encodeURIComponent(S.pin)); const h = '#' + q.join('&');
      if (h !== S.lastHash && h !== location.hash) { S.lastHash = h; try { history.replaceState(null, '', location.pathname + location.search + h); } catch (e) { /* the address stays */ } } }, 300); }
  function applyHash() { S.hashApplied = true; const h = location.hash.slice(1); if (api.setViewMode) { if (/(^|&)m=(co|both|dense)(&|$)/.test(h)) api.setViewMode('dense'); else if (/(^|&)m=ar(eas)?(&|$)/.test(h)) api.setViewMode('areas'); } /* no m=: the default, Both */ if (!/(^|&)v=/.test(h)) return; S.lastHash = '#' + h; if (S.card && !/(^|&)pin=/.test(h)) closeCard(); const P = new URLSearchParams(h), v = (P.get('v') || '').split(',').map(Number);
    if (P.get('hn') === '0') S.hn = false; sync();
    const wantF = new Set(P.getAll('f').map((x) => x.toLowerCase())); let clicked = 0;
    document.querySelectorAll('#atlas-fields button[data-f]').forEach((b) => { if (wantF.has(b.dataset.f.toLowerCase()) !== (b.getAttribute('aria-pressed') === 'true')) { b.click(); clicked++; } });
    const go = () => { if (v.length === 3 && v.every(Number.isFinite)) api.fly(v[1], v[0], v[2], true); const pin = P.get('pin');   // a field chip refits the map: the view from the address comes after it
      if (pin) pinsP.then(() => { const p = S.pins.find((x) => x.slug === pin); if (p) { needStatus(); setTimeout(() => { S.rec = null; render(); openCard(p, (S.rec || (S.rec = recount())).co.get(p.slug) || 0); }, 300); } }); };
    if (clicked) setTimeout(go, 900); else go(); }
  addEventListener('hashchange', () => { if (S.on && location.hash !== S.lastHash) applyHash(); });
  place(); S.on = false;
  const api2 = { tick(on) { S.on = !!on; layer.hidden = !on; panel.hidden = !on; wrap.classList.toggle('gp-off', !on); if (on) { if (!S.hashApplied) { applyHash(); } schedule(); } },
    state() { const rg = S.region || {}; return { level: S.level, deg: S.deg, region: rg.name, set: rg.set, employers: rg.e, roles: rg.n, tier: S.tier, hubCircles: true, hubs: S.hub ? { outDots: S.hub.outDots || 0, labels: S.hub.labels, dots: S.hub.dots, sum: S.hub.sum, inView: S.hub.inView, overCap: S.hub.over } : null, hubSum: S.hubSum, cross: S.cross, regions: (S.drawn || []).filter((d) => d.kind === 'region').length, dots: (S.drawn || []).filter((d) => d.kind === 'dot').length, labels: (S.drawn || []).filter((d) => d.kind === 'city' || d.kind === 'country').length, pills: (S.drawn || []).filter((d) => d.kind === 'city' || d.kind === 'country'), pins: (S.drawn || []).filter((d) => d.kind === 'pin'), pillSum: S.pillSum, hidden: S.hidden, listSum: S.listSum, listN: S.listN, parts: S.parts,
      world: S.rec ? { roles: S.rec.world.n, employers: S.rec.world.e.size, located: S.rec.located, none: S.rec.none, countrySum: [...S.rec.cc.values()].reduce((t, o) => t + o.n, 0), citySum: [...S.rec.city].reduce((t, n) => t + n, 0) } : null,
      hiringNow: S.hn, logos: S.logos, view: S.view, card: S.card ? S.card.p.slug : null, pinsLoaded: S.pins.length, pinsDropped: S.pinsDropped || [], pinsAll: S.pinsAll, pinsWhy: S.pinsWhy || [], clusters: (S.drawn || []).filter((d) => d.kind === 'cluster').length, ms: Math.round(performance.now() - S.t0), renders: S.renders }; },
    fly: api.fly, openPin(slug) { const p = S.pins.find((x) => x.slug === slug); if (p) openCard(p, (S.rec || (S.rec = recount())).co.get(slug) || 0); },
    toggleHiring(v) { S.hn = !!v; sync(); schedule(); } };
  return api2;
}
