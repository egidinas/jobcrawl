// Role atlas: a network map of the board, drawn the way maps of science are drawn (jobcrawl/map/atlas.py builds the layout):
// roles linked to their nearest roles by meaning, grouped by community detection (regions and finer neighbourhoods),
// and placed on the plane by relaxing that network (UMAP). Labels name each group by its distinctive title words, fields
// and the statements it leans to. Roles newer than the layout are placed at the mean position of their nearest mapped roles.
// Nothing is uploaded; no model download unless a CV is read.
import { loadConfig, dataUrl, roleLink, companyLink, defaultScope, modelCache, L, esc, isDe, pick, cleanCo, coHtml, storageKey } from './app.js';
import { makeIndex, tasteScores, tasteWeight } from './match.js';
import * as PF from './profile.js';
// company tile: the stored logo (via company-index.json when available, avoiding 404s), else the site's monogram tile
// (same letters and the same hue formula as mono_hue), so a missing logo never leaves a gap or a broken image
let coIdx = null, coIdxP = null;   // null: not loaded yet (monogram); false: not available (the stored logo by its slug)
const coIdxLoad = () => coIdxP || (coIdxP = fetch('/company-index.json').then((r) => (r.ok ? r.json() : false)).then((d) => { coIdx = d || false; }).catch(() => { coIdx = false; }));   // after the first paint
function coLogo(slug, name) {
  const letters = ((String(name || '').match(/[A-Za-z0-9]+/g) || []).slice(0, 2).map((w) => w[0]).join('').toUpperCase()) || '?';
  const key = String(slug || name || ''); let hue = 0; for (const ch of key) hue += ch.codePointAt(0); hue = (hue * 37) % 360;
  const mono = `<span class="atlas-co-logo mono" style="--h:${hue}" aria-hidden="true">${esc(letters)}</span>`;
  if (!slug || coIdx === null) return mono;
  if (coIdx) {
    const entry = coIdx[slug];
    if (!entry || !entry[1]) return mono;
    const src = entry[1].startsWith('/') ? entry[1] : '/' + entry[1];
    return `<span class="atlas-co-logo" aria-hidden="true"><img src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;const s=this.parentElement;s.className='atlas-co-logo mono';s.style.setProperty('--h','${hue}');s.textContent='${esc(letters).replace(/'/g, '')}'"></span>`;
  }
  return `<span class="atlas-co-logo" aria-hidden="true"><img src="assets/company/${esc(slug)}.png" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;const s=this.parentElement;s.className='atlas-co-logo mono';s.style.setProperty('--h','${hue}');s.textContent='${esc(letters).replace(/'/g, '')}'"></span>`;
}
const cfg = await loadConfig();
// the shared design tokens (site/assets/design-tokens.json, the one source for the live pages and the deck): the domain palette and the glow of a company circle.
// Without the file (a standalone jobcrawl page) the map keeps its own colours.
const TK = await fetch(new URL('design-tokens.json', import.meta.url)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
// atlas-fx.js (the deck's renderer, site asset next to this file): colour-preserving glow, KDE territories. Without it (a standalone page) the map keeps its own field.
const FX = await new Promise((ok) => { if (!TK || !TK.field) return ok(null); if (globalThis.AtlasFX) return ok(globalThis.AtlasFX); const u = new URL('atlas-fx.js', import.meta.url); u.search = new URL(import.meta.url).search;
  const sc = document.createElement('script'); sc.src = u.href; sc.onload = () => ok(globalThis.AtlasFX || null); sc.onerror = () => ok(null); document.head.appendChild(sc); });
// the role families' own palette (tokens region.*, the PRINT_FAMILIES hues drawn vivid) keyed by the region label
const FAMKEY = { 'Software & Data': 'software', 'IT & Cybersecurity': 'it', 'Systems & Mission Engineering': 'systems', 'Electronics & RF': 'electronics', 'Optics, Photonics & Quantum': 'optics', 'Mechanical & Structures': 'mechanical',
  'Propulsion & Thermal': 'propulsion', 'Manufacturing & Production': 'manufacturing', 'Test & Verification': 'test', 'Quality & Product Assurance': 'quality', 'Supply Chain & Procurement': 'supply', 'Facilities & EHS': 'facilities',
  'Programmes, Projects & Product': 'programmes', 'Business, Sales & Communications': 'business', 'Corporate, Finance & People': 'corporate', 'Research & Academia': 'research' };
// a company the data holds only by its slug ("yardstick-robotics") is shown as words ("Yardstick Robotics"); other names stay as they are
const slugWords = (n) => { n = String(n ?? ''); return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(n) ? n.replace(/-/g, ' ').replace(/(^|\s)(\p{L})/gu, (m, a, b) => a + b.toUpperCase()) : n; };
// "1 open role", "2 open roles"
const rolesW = (n) => (n === 1 ? L('open role', 'offene Stelle') : L('open roles', 'offene Stellen'));
// the shared regions (side/regions.json of the data folder: one colour per area, the same file on the role and the company atlas); missing or unusable: the map keeps its own glow
const REG = FX && FX.loadRegions ? await FX.loadRegions(dataUrl('side/regions.json')) : null, REGC = FX && FX.loadRegions ? await FX.loadRegions(dataUrl('side/company-regions.json')) : null;   // REG: the role map's areas; REGC: the company map's own (else it takes REG)
const REGL = REG && FX.regionLookup ? FX.regionLookup(REG) : null, REGLC = REGC && FX.regionLookup ? FX.regionLookup(REGC) : REGL;
if (FX) { FX.regionsData = REG; FX.regionsDataCo = REGC || REG; }
const regOf = (Ly) => (Ly.kind === 'companies' ? REGC || REG : REG), reglOf = (Ly) => (Ly.kind === 'companies' ? REGLC : REGL);
const lighten = (hex, k) => { const [r, g, b] = hexRgb(hex); return '#' + [r, g, b].map((v) => Math.round(v * (1 - k) + 255 * k).toString(16).padStart(2, '0')).join(''); };
const ez = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };   // 0..1 eased: every zoom-dependent look is a continuous function of the zoom, never a switch
const GEO_SHADE = { on: (() => { try { return localStorage.getItem(storageKey('atlas-geo-shade')) === '1'; } catch (e) { return false; } })() };
let WATER_CREDIT = '';   // set when a scope file carries lakes or a water_source: the map credits then name it
const NEON = { n: 0, cap: 1800, rMax: 14 };
   // rMax: no circle wider than 14 px (3,000 open roles would be 74 px), so the biggest employers do not cover the map   // neon circles per frame beyond this are drawn as plain dots (a soft clamp on the summed glow of a dense scene)
// one company / site circle (deck slides 3 and 5): a translucent disc, a crisp ring in the domain colour, a soft halo and a bright small centre, blended additively;
// n = open roles (size), dom = the domain id (the per-domain halo factor), a = overall alpha
function calmDot(ctx, X, Y, n, hex, a, zt) {   // the company atlas with shared regions: small dots in three tiers by open roles, a light tint, translucent, growing only modestly with the zoom
  const r = (n >= 20 ? 3.4 : n >= 5 ? 2.5 : n >= 1 ? 1.8 : 1.3) * (1 + 0.5 * zt), [R0, G0, B0] = hexRgb(hex), lt = [R0, G0, B0].map((v) => Math.round(v * 0.7 + 255 * 0.3)).join(',');
  ctx.globalAlpha = Math.min(1, 0.72 * a); ctx.fillStyle = `rgb(${lt})`; ctx.beginPath(); ctx.arc(X, Y, r, 0, 7); ctx.fill();
  if (r > 2) { ctx.globalAlpha = Math.min(1, 0.5 * a); ctx.strokeStyle = 'rgba(5,6,12,0.8)'; ctx.lineWidth = 0.7; ctx.stroke(); } }
function neonDot(ctx, X, Y, n, hex, dom, a = 1, halo = true, ringK = 1) {
  if (REG && arguments.length && neonDot.calm) { calmDot(ctx, X, Y, n, hex, a, neonDot.zt); return; }
  const G = TK.glow, C = TK.company_circle, r = Math.min(NEON.rMax, C.r_base + C.r_per_sqrt_roles * Math.sqrt(Math.max(0, n))), [R0, G0, B0] = hexRgb(hex), rgba = (al) => `rgba(${R0},${G0},${B0},${Math.max(0, al)})`;
  ctx.save(); ctx.globalCompositeOperation = G.blend || 'lighter';
  if (halo && NEON.n < NEON.cap) { const hr = r * G.halo_radius_k + G.halo_radius_add, ha = G.halo_alpha * ((G.halo_domain_factor || {})[dom] || 1) * a, gd = ctx.createRadialGradient(X, Y, 0, X, Y, hr);
    gd.addColorStop(0, rgba(ha)); gd.addColorStop(G.halo_mid_stop, rgba(ha * G.halo_mid_factor)); gd.addColorStop(1, rgba(0)); ctx.globalAlpha = 1; ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(X, Y, hr, 0, 7); ctx.fill(); NEON.n++; }
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1; ctx.fillStyle = rgba(C.fill_alpha * a * 1.6); ctx.beginPath(); ctx.arc(X, Y, r, 0, 7); ctx.fill();   // the disc is drawn over the shading (the glow is under the rings)
  ctx.strokeStyle = rgba(C.ring_alpha * a); ctx.lineWidth = C.ring_px * ringK; ctx.stroke();
  const cr = Math.max(C.centre_min, C.centre_k * r), mix = C.centre_white_mix; ctx.fillStyle = `rgba(${Math.round(R0 + (255 - R0) * mix)},${Math.round(G0 + (255 - G0) * mix)},${Math.round(B0 + (255 - B0) * mix)},${C.centre_alpha * a})`; ctx.beginPath(); ctx.arc(X, Y, cr, 0, 7); ctx.fill();
  ctx.restore();
}
// the geography's view (owner 2026-11-30, item 15): 'areas' (the shading and the hubs, default) or 'co' (one dot per company location); #...&m=co in
// the address, read here so the first paint is already the chosen view
// how the roles and companies are drawn (owner 2026-12-01, "I like the dot view"): 'dots' = every point on its own (the default), 'clusters' = the
// colour field and glow behind the points. Read before the first paint and kept per visitor, so the map never starts in one look and swaps to the other.
const COLORBY = { v: new URLSearchParams(location.search).get('colorby') === 'field' ? 'field' : 'family' };   // company atlas: colour by role family (default) or by field (the deck's company slide); ?colorby=field links to it
const VIEWM = { mode: (() => { try { const q = new URLSearchParams(location.search).get('look'), v = q || localStorage.getItem(storageKey('atlas-look')); return v === 'dots' ? 'dots' : 'clusters'; } catch (e) { return 'clusters'; } })() };   // the galaxy (glow and territories) is the default (owner 2026-12-01); Dots stays as the other look
const GEO_VIEW0 = /(^#|&)m=ar(eas)?(&|$)/.test(location.hash) ? 'areas' : 'dense';   // the geography opens on the dense view: every company a dot in its domain colour, the areas as quiet names on top (owner 2026-12-03); #m=areas: the shaded areas with the hubs; the older #m=co and #m=both land on the dense view
PF.setPersonas(cfg.personas);
const K = PF.keys();
const mount = document.getElementById('atlas-mount'); if (!mount) throw new Error('no #atlas-mount');
// a page of its own for each view (optional): data-mode is the view of this page, data-pages the page of each view and data-titles its title
// ({roles, companies, geo}, as JSON). The address and the title follow the view; links to those pages switch the view in place
const jsonAttr = (k) => { try { return JSON.parse(mount.dataset[k] || 'null'); } catch (e) { return null; } };
const PAGES = jsonAttr('pages'), TITLES = jsonAttr('titles');
// data-shape="off" on the mount: no profile (statements, CV, the ▲ ● ▼ marks); the section keeps only the display options
const SHAPE = mount.dataset.shape !== 'off';
// the scopes of config.json, in order: a role's scope bits (match-attrs.json) follow this order
// the page's own default scope (the mount's data-default-scope, e.g. 'worldwide' on the role and company atlas pages), else the config's: read before
// the first paint, so the map never opens on one scope and then switches
const pageScope = (() => { const id = mount.dataset.defaultScope, k = id ? cfg.scopes.findIndex((x) => x.id === id) : -1; return k >= 0 ? k : defaultScope(); })();
const scopeOpts = cfg.scopes.map((x, k) => `<option value="${k}"${k === pageScope ? ' selected' : ''}>${L(x.label.en, x.label.de)}</option>`).join('');
const fieldLabel = (id) => { const f = (cfg.fields || []).find((x) => x.id === id); return f ? pick(f.label.en, f.label.de) : id; };
const ANY = (() => { const k = cfg.scopes.findIndex((x) => x.match && x.match.any); return k < 0 ? cfg.scopes.length - 1 : k; })();   // the scope with every role: the whole-map layout
const perScope = cfg.atlas_maps === 'per_scope';   // web.atlas_maps: a separate map per region filter (else one map, filters hide what is outside)
const loadRatings = () => { try { return JSON.parse(localStorage.getItem(K.ratings) || '{}'); } catch (e) { return {}; } };
const saveRatings = (r) => { try { localStorage.setItem(K.ratings, JSON.stringify(r)); } catch (e) { /* kept for this page only */ } };
let ratings = loadRatings();

const style = document.createElement('style');
style.textContent = `
.atlas-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin-inline:min(0px,calc(50% - min(820px,50vw - 24px)))}
.atlas-bar{display:flex;gap:10px 16px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px}
.atlas-bar label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted)}
.atlas-bar select{padding:7px 8px;border:1px solid var(--line);border-radius:6px;background:var(--paper);color:var(--ink);font:inherit;font-size:14px}
.atlas-views button,.atlas-pills button,.atlas-fields button,.atlas-side button.sm,.atlas-shape button.sm{all:unset;cursor:pointer;font-size:13px;padding:5px 11px;border:1px solid var(--line);border-radius:14px;color:var(--muted)}
.atlas-views button[aria-pressed=true],.atlas-pills button[aria-pressed=true],.atlas-fields button[aria-pressed=true]{border-color:var(--accent-text);color:var(--accent-text);font-weight:600}
.atlas-fieldbox{margin-bottom:10px}.atlas-fieldbox summary{cursor:pointer;font-size:13px;color:var(--text)}.atlas-fieldbox summary>span:first-child{font-weight:600}.atlas-fieldbox[open] summary{margin-bottom:8px}
.atlas-gopts{flex:1 1 100%}.atlas-gopts>summary{cursor:pointer;font-size:12.5px;color:var(--accent-text);list-style:none;width:max-content}.atlas-gopts>summary::-webkit-details-marker{display:none}.atlas-gopts .gopts{display:flex;flex-wrap:wrap;gap:8px 22px;align-items:center;margin-top:6px}.atlas-gopts .gopt{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}.atlas-gopts .gopt input[type=range]{width:min(220px,40vw)}
.atlas-mount[data-mode=geo]:not(.geo-ready) .atlas-bar,.atlas-mount[data-mode=geo]:not(.geo-ready) .atlas-fieldbox,.atlas-mount[data-mode=geo]:not(.geo-ready) #atlas-status{display:none}   /* the map's first frame is the map: the roles atlas controls (Dots, Clusters, Lens) do not show while it loads */
.atlas-mount.al-pre{display:flex;flex-direction:column}.atlas-mount.al-pre>.atlas-grid{order:1}.atlas-mount.al-pre>.atlas-bar{order:2;margin:10px 0 0}.atlas-mount.al-pre>.atlas-fieldbox{order:3}
@media(min-width:1100px){.atlas-mount.al-pre:not(.al-ready) .atlas-stage{margin-right:354px}}   /* the module's side list takes 340 px + gap beside the map: kept free from the first frame, so the map keeps its width when the list arrives */   /* a site module puts the map first and the controls under it: the same order from the first paint, so nothing jumps when it arrives */
.atlas-logos{position:absolute;inset:0;pointer-events:none;overflow:hidden}.atlas-lg{all:unset;position:absolute;left:0;top:0;width:30px;height:30px;box-sizing:border-box;border-radius:50%;border:2px solid var(--accent-text);background:#fff;box-shadow:0 0 0 1px rgba(5,6,12,.75);transition:scale .15s;pointer-events:auto;cursor:pointer;overflow:hidden}.atlas-lg[hidden]{display:none}.atlas-lg:hover,.atlas-lg:focus-visible{z-index:3;scale:1.12;outline:none}.atlas-lg .atlas-co-logo{width:100%;height:100%;margin:0;border-radius:50%}.atlas-lg .atlas-co-logo img{padding:5px;box-sizing:border-box;object-fit:contain}
.geo-both .gp-hub{background:color-mix(in srgb,var(--accent) 6%,transparent)!important;border-color:color-mix(in srgb,var(--accent-text) 16%,transparent)!important;box-shadow:none!important}.geo-both .gp-pin{display:none}   /* Both: the dots are the companies, the hub circle fades (its name and count stay), the pins' logos come from the dots */
.atlas-method{margin:6px 0 0;font-size:12.5px;color:var(--muted);line-height:1.5}.atlas-method>summary{cursor:pointer;color:var(--accent-text);list-style:none;width:max-content}.atlas-method>summary::-webkit-details-marker{display:none}.atlas-method .gm{max-width:70ch;margin-top:4px}
.atlas-fields button[hidden]{display:none}.atlas-views{display:flex;gap:6px;flex-wrap:wrap}.atlas-ctl{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.atlas-ctl-l{font-size:12.5px;color:var(--muted);margin-right:2px}.atlas-pills{display:flex;gap:6px;flex-wrap:wrap}.atlas-hide{display:none!important}.atlas-fields{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.atlas-stage{user-select:none;-webkit-user-select:none;position:relative;border:1px solid var(--line);border-radius:10px;background:var(--panel);overflow:hidden}
.atlas-stage canvas{display:block;width:100%;height:auto;touch-action:none;cursor:grab}.atlas-stage.iact .gp-layer,.atlas-stage.iact .atlas-hover{visibility:hidden}
.atlas-stage:fullscreen{border-radius:0;border:0;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center}
.atlas-stage:-webkit-full-screen{border-radius:0;border:0;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center}
.atlas-zoom{position:absolute;right:8px;top:8px;display:flex;flex-direction:column;gap:4px}.atlas-zoom button{all:unset;cursor:pointer;width:30px;height:30px;text-align:center;line-height:30px;border:1px solid var(--line);border-radius:6px;background:var(--paper);color:var(--ink);font-size:16px}.atlas-zoom button:focus-visible{outline:2px solid var(--accent)}
.atlas-area{border:1px solid var(--line);border-radius:8px;padding:8px 12px;background:var(--panel);font-size:13px;display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 16px}.atlas-area b{font-size:14px}.atlas-area .lean{color:var(--muted)}
.atlas-side{display:flex;flex-direction:column;gap:10px;min-width:0}
.atlas-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}.atlas-list>li:not(.atlas-item){grid-column:1/-1}
.atlas-item{border:1px solid var(--line);border-radius:8px;padding:8px 10px;background:var(--paper);min-width:0}
.atlas-item .t{font-weight:600;overflow-wrap:anywhere;font-size:14px;color:var(--ink);text-decoration:none}.atlas-item .t:hover{color:var(--accent-text);text-decoration:underline}
.atlas-item .m{font-size:12.5px;color:var(--muted)}.fn-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.fn-tag,.dom-tag{font-size:11px;line-height:1.5;padding:0 7px;border-radius:9px;border:1px solid color-mix(in srgb,var(--c) 55%,transparent);color:var(--ink,inherit)}.fn-tag{background:color-mix(in srgb,var(--c) 22%,transparent)}.fn-tag.fn-hybrid::before{content:'+ ';opacity:.7}.dom-tag{background:transparent;border-style:dashed}
.atlas-new{font-size:11px;padding:0 6px;border-radius:8px;border:1px solid currentColor;margin-left:6px;opacity:.85}
.atlas-pop{position:absolute;z-index:2;width:240px;max-width:calc(100% - 12px);box-sizing:border-box;display:flex;flex-direction:column;gap:5px;padding:9px 30px 10px 11px;border:1px solid var(--line);border-radius:8px;background:var(--paper);color:var(--ink);font-size:13px;box-shadow:0 6px 18px rgba(0,0,0,.28)}
.atlas-pop[hidden]{display:none}.atlas-pop .t{font-weight:600;font-size:14px;overflow-wrap:anywhere;color:var(--ink);text-decoration:none}.atlas-pop a.t:hover{color:var(--accent-text);text-decoration:underline}
.atlas-pop .m{font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}.atlas-pop .atlas-vote{margin-top:2px}
.atlas-pop-x{all:unset;cursor:pointer;position:absolute;right:6px;top:4px;width:22px;height:22px;text-align:center;line-height:22px;font-size:16px;color:var(--muted)}.atlas-pop-x:focus-visible{outline:2px solid var(--accent)}
.atlas-vote{display:inline-flex;gap:2px;margin-top:4px}.atlas-vote button{all:unset;cursor:pointer;font-size:13px;padding:2px 8px;border:1px solid var(--line);border-radius:5px;color:var(--muted)}.atlas-vote button.on{background:var(--accent);color:var(--btn-fg,#fff);border-color:var(--accent)}
.atlas-item .hd{all:unset;cursor:pointer;font-weight:600;overflow-wrap:anywhere;font-size:14px;color:var(--ink);display:block}.atlas-item .hd:hover{color:var(--accent-text)}.atlas-item .hd::after{content:'▾';margin-left:6px;color:var(--muted);font-weight:400}.atlas-item.open .hd::after{content:'▴'}.atlas-item .snip{font-size:12.5px;color:var(--muted);margin-top:3px;overflow-wrap:anywhere}.atlas-item .more{display:none;flex-direction:column;gap:8px;margin-top:8px}.atlas-item.open .more{display:flex}.atlas-item.open .snip{display:none}.atlas-item .facts{display:flex;gap:4px 12px;flex-wrap:wrap;font-size:12.5px;color:var(--muted)}.atlas-item .txt{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13.5px;line-height:1.5;max-height:22em;overflow:auto;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--panel)}.atlas-item .links{display:flex;gap:12px;flex-wrap:wrap;font-size:13.5px}.co-roles{margin:0;padding-left:18px;font-size:13.5px}
.atlas-badge-tracked{display:inline-flex;align-items:center;font-size:11px;padding:1px 6px;border-radius:10px;background:rgba(46,160,67,0.15);color:#3fb950;font-weight:600;margin-left:6px;border:1px solid rgba(46,160,67,0.3);vertical-align:middle}
.atlas-tag-tier{display:inline-block;font-size:11px;padding:1px 7px;border-radius:10px;color:#fff;font-weight:600;margin-left:6px;vertical-align:middle}
.co-has-roles{color:var(--accent-text);font-weight:600}
.co-no-roles{color:var(--muted);font-style:italic}
.atlas-shape.shape-off :is(.personas,.prefs,.shape-cv,.shape-save,label:has(#atlas-taste)){display:none}.atlas-shape{border:1px solid var(--line);border-radius:10px;background:var(--panel);margin-bottom:12px}.atlas-shape>summary{cursor:pointer;padding:10px 14px;list-style:none}.atlas-shape>summary::-webkit-details-marker{display:none}
.shape-body{padding:0 14px 14px;display:flex;flex-direction:column;gap:12px}.prefs{display:grid;grid-template-columns:1fr auto 1fr;gap:6px 10px;align-items:center;font-size:13px}
.prefs .pa{text-align:right}.prefs .pb{text-align:left}.pref5{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}.pref5 button{all:unset;cursor:pointer;width:26px;height:24px;text-align:center;border-right:1px solid var(--line);color:var(--muted);font-size:12px}.pref5 button:last-child{border-right:0}.pref5 button.on{background:var(--accent);color:var(--btn-fg,#fff)}.pref5 button:focus-visible{outline:2px solid var(--accent)}
@media(max-width:600px){.prefs{grid-template-columns:1fr}.prefs .pa,.prefs .pb{text-align:left}}
.shape-cv{display:flex;flex-direction:column;gap:6px}.shape-cv textarea{width:100%;min-height:80px;box-sizing:border-box;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--paper);color:var(--ink);font:inherit;font-size:13px}
.personas{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:13px}.personas button{all:unset;cursor:pointer;font-size:12.5px;padding:4px 10px;border:1px solid var(--line);border-radius:12px;color:var(--muted)}.personas button[aria-pressed=true]{border-color:var(--accent-text);color:var(--accent-text);font-weight:600}.personas button:focus-visible{outline:2px solid var(--accent)}
.shape-save{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center}
.shape-toggle{font-size:13px;display:flex;gap:6px;align-items:center}
.atlas-note{font-size:12.5px;color:var(--muted)}
.atlas-legend{display:block;margin:2px 0 4px;font-size:12.5px;line-height:1.7;color:var(--ink)}
.atlas-strip{margin:6px 0 2px;font-size:13px;line-height:1.55;color:var(--ink)}.atlas-strip .sub{display:block;font-size:12px;opacity:.78}.atlas-src{display:block;font-size:11.5px;opacity:.7;margin-top:4px}
.atlas-scrub{display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap;padding:7px 10px;border-top:1px solid var(--line);background:var(--panel);font-size:13px;color:var(--ink)}
.atlas-scrub[hidden]{display:none}
.atlas-scrub button{all:unset;cursor:pointer;width:28px;height:26px;text-align:center;line-height:26px;border:1px solid var(--line);border-radius:6px;background:var(--paper);color:var(--ink);font-size:12px}.atlas-scrub button:focus-visible{outline:2px solid var(--accent)}
.atlas-seg{display:inline-flex}.atlas-seg button{width:auto;padding:0 10px;white-space:nowrap;border-radius:0;margin-left:-1px}.atlas-seg button:first-child{border-radius:6px 0 0 6px;margin-left:0}.atlas-seg button:last-child{border-radius:0 6px 6px 0}.atlas-seg button[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--paper)}.atlas-seg button[hidden]{display:none}
.atlas-scrub input[type=range]{flex:1 1 200px;min-width:120px;margin:0;accent-color:var(--accent)}
.atlas-scrub label{display:flex;gap:5px;align-items:center;font-size:12.5px;color:var(--muted);white-space:nowrap}
.tl-label{white-space:nowrap;font-variant-numeric:tabular-nums;min-width:12em}
.atlas-stage:fullscreen .atlas-scrub,.atlas-stage:-webkit-full-screen .atlas-scrub{position:absolute;left:0;right:0;bottom:0;border-top:0;background:color-mix(in srgb,var(--panel) 72%,transparent)}
.atlas-area .chg{display:flex;gap:8px;align-items:center;font-size:12.5px;color:var(--muted);flex-wrap:wrap;width:100%}
.atlas-chart{width:120px;height:24px;flex:none}
.atlas-co-logo{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin-right:8px;border-radius:5px;background:#fff;overflow:hidden;vertical-align:middle}
.atlas-co-logo img{width:100%;height:100%;object-fit:contain;padding:2px;box-sizing:border-box}
.atlas-co-logo.mono{background:hsl(var(--h) 42% 30%);color:#fff;font:700 11px/1 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.02em}
.atlas-link-t{display:flex;gap:6px;align-items:center;font-size:13px;color:var(--ink);padding-bottom:7px;cursor:pointer}
.atlas-banner{position:absolute;left:8px;top:56px;z-index:3;max-width:calc(100% - 60px);box-sizing:border-box;padding:6px 30px 6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--paper);color:var(--ink);font-size:12.5px;line-height:1.4;box-shadow:0 4px 14px rgba(0,0,0,.2);overflow-wrap:anywhere}.atlas-banner[hidden]{display:none}
.atlas-banner-x{all:unset;cursor:pointer;position:absolute;right:6px;top:4px;width:20px;height:20px;text-align:center;line-height:20px;font-size:15px;color:var(--muted)}.atlas-banner-x:focus-visible{outline:2px solid var(--accent)}
.atlas-pop-go{all:unset;cursor:pointer;align-self:flex-start;margin-top:4px;font-size:12.5px;padding:4px 10px;border:1px solid var(--accent-text);border-radius:12px;color:var(--accent-text)}.atlas-pop-go:focus-visible{outline:2px solid var(--accent)}
`;
document.head.appendChild(style);
if (cfg.atlas_links && cfg.atlas_links.module && (mount.dataset.mode || 'roles') !== 'geo') mount.classList.add('al-pre');
mount.innerHTML = `<div class="atlas-bar">
<div class="atlas-views" id="atlas-mode" role="group"><button type="button" data-m="roles" aria-pressed="true">${L('Roles', 'Stellen')}</button><button type="button" data-m="companies" aria-pressed="false">${L('Companies', 'Firmen')}</button>${cfg.geomap ? `<button type="button" data-m="geo" aria-pressed="false">${L('Map', 'Karte')}</button>` : ''}</div>
<div class="atlas-ctl"><span class="atlas-ctl-l">${L('Where', 'Wo')}</span><span class="atlas-pills" data-for="atlas-scope" role="group"></span><select id="atlas-scope" class="atlas-hide" aria-hidden="true" tabindex="-1">${scopeOpts}</select></div>
<div class="atlas-ctl" id="atlas-cocol-ctl" hidden><span class="atlas-ctl-l">${L('Colour', 'Farbe')}</span><span class="atlas-pills" data-for="atlas-cocol" role="group"></span><select id="atlas-cocol" class="atlas-hide" aria-hidden="true" tabindex="-1"><option value="type" selected>${L('company type', 'Firmentyp')}</option><option value="domain">${L('domain', 'Domäne')}</option><option value="hiring">${L('hiring for', 'sucht für')}</option></select></div>
<div class="atlas-ctl" id="atlas-colorby-ctl" hidden><span class="atlas-ctl-l">${L('Colour by', 'Farbe nach')}</span><span class="atlas-pills" data-for="atlas-colorby" role="group"></span><select id="atlas-colorby" class="atlas-hide" aria-hidden="true" tabindex="-1"><option value="family">${L('Role family', 'Berufsfamilie')}</option><option value="field">${L('Field', 'Fachgebiet')}</option></select></div>
<div class="atlas-ctl" id="atlas-look-ctl"><span class="atlas-ctl-l">${L('View', 'Ansicht')}</span><span class="atlas-pills" data-for="atlas-look" role="group"></span><select id="atlas-look" class="atlas-hide" aria-hidden="true" tabindex="-1"><option value="dots">${L('Dots', 'Punkte')}</option><option value="clusters">${L('Clusters', 'Cluster')}</option></select></div>
<div class="atlas-ctl"><span class="atlas-ctl-l">${L('Lens', 'Lupe')}</span><span class="atlas-pills" data-for="atlas-size" role="group"></span><select id="atlas-size" class="atlas-hide" aria-hidden="true" tabindex="-1"><option value="0.05">${L('small', 'klein')}</option><option value="0.09">${L('medium', 'mittel')}</option><option value="0.16">${L('large', 'groß')}</option><option value="0" selected>${L('off', 'aus')}</option></select></div>
<div class="atlas-ctl"><span class="atlas-pills" role="group"><button type="button" data-toggle="atlas-linked" title="${esc(pick('Carry the selection to the other view when switching', 'Die Auswahl beim Wechsel in die andere Ansicht mitnehmen'))}">${L('Linked views', 'Verknüpfte Ansichten')}</button></span><input type="checkbox" id="atlas-linked" class="atlas-hide" checked aria-hidden="true" tabindex="-1"></div>
</div>
<details class="atlas-fieldbox" id="atlas-fieldbox" open><summary id="atlas-fields-sum"></summary><div class="atlas-fields" id="atlas-fields" role="group"></div></details>
<div class="atlas-grid"><div>
<div class="atlas-stage"><canvas id="atlas-cv" width="900" height="640"></canvas><div class="atlas-zoom"><button type="button" id="atlas-zin" aria-label="zoom in">+</button><button type="button" id="atlas-zout" aria-label="zoom out">−</button><button type="button" id="atlas-zreset" aria-label="whole map">⟲</button><button type="button" id="atlas-fs" aria-label="${esc(pick('Full screen', 'Vollbild'))}" title="${esc(pick('Full screen', 'Vollbild'))}">⛶</button><button type="button" id="atlas-save-img" aria-label="${esc(pick('Save as image', 'Als Bild speichern'))}" title="${esc(pick('Save as image', 'Als Bild speichern'))}">⤓</button></div><div class="atlas-scrub" id="atlas-scrub" hidden><button type="button" id="atlas-play" aria-label="${esc(pick('Play', 'Abspielen'))}" title="${esc(pick('Play through time', 'Durch die Zeit abspielen'))}">▶</button><input type="range" id="atlas-time" min="0" max="0" value="0" aria-label="${esc(pick('Time', 'Zeitpunkt'))}"><span class="tl-label" id="atlas-tlabel"></span><label><input type="checkbox" id="atlas-heat"> ${L('Hot and cold spots', 'Wo es wächst und schrumpft')}</label></div>${cfg.geomap ? `<div class="atlas-scrub" id="atlas-geo" hidden><span>${L('Show', 'Zeige')}</span><span class="atlas-seg" id="atlas-gview" role="group" aria-label="${esc(pick('Map view', 'Kartenansicht'))}"><button type="button" data-v="dense" aria-pressed="${GEO_VIEW0 === 'dense'}" title="${esc(pick('Every company as a dot in its domain colour, the areas named on top', 'Jede Firma als Punkt in der Farbe ihrer Domäne, die Gebiete darüber benannt'))}">${L('Companies', 'Firmen')}</button><button type="button" data-v="areas" aria-pressed="${GEO_VIEW0 === 'areas'}" title="${esc(pick('Areas shaded by open roles, with the hubs', 'Flächen nach offenen Stellen, mit den Zentren'))}">${L('Areas', 'Flächen')}</button></span><details class="atlas-gopts"><summary>${esc(pick('Map options', 'Karteneinstellungen'))}</summary><div class="gopts"><span class="gopt"><label class="gopt-shade"><input type="checkbox" id="atlas-shade"${GEO_SHADE.on ? " checked" : ""}> ${L('Shade districts by open roles (one blue ramp)', 'Bezirke nach offenen Stellen schattieren (eine Blauskala)')}</label></span><span class="gopt"><span>${L('Distortion', 'Verzerrung')}</span><span class="atlas-seg" id="atlas-morph" role="group" aria-label="${esc(pick('Distortion by roles', 'Verzerrung nach Stellen'))}"><button type="button" data-t="0" aria-pressed="false" title="${esc(pick('The true map', 'Die echte Karte'))}">${L('Off', 'Aus')}</button><button type="button" data-t="0.5" aria-pressed="true" title="${esc(pick('Areas follow the roles in part: the unequal spread, with the shapes kept recognisable', 'Flächen folgen den Stellen zum Teil: die ungleiche Verteilung, die Formen bleiben erkennbar'))}">${L('Moderate', 'Mäßig')}</button><button type="button" data-t="1" aria-pressed="false" title="${esc(pick('Every area sized by its share of the roles', 'Jede Fläche nach ihrem Anteil an den Stellen'))}">${L('Full', 'Voll')}</button></span><input type="range" id="atlas-morph-t" min="0" max="1" step="0.005" value="0.5" aria-label="${esc(pick('Distortion, from the true map to areas by roles', 'Verzerrung, von der echten Karte bis zu Flächen nach Stellen'))}"></span><span class="gopt"><span>${L('Branches', 'Standorte')}</span><span class="atlas-seg" id="atlas-branches" role="group"><button type="button" data-b="now" aria-pressed="true" title="${esc(pick('Where roles are open now', 'Wo Stellen offen sind'))}">${L('Open now', 'Offen')}</button><button type="button" data-b="file" aria-pressed="true" title="${esc(pick('Locations on file, also where nothing is open', 'Hinterlegte Standorte, auch ohne offene Stelle'))}">${L('On file', 'Hinterlegt')}</button><button type="button" data-b="past" aria-pressed="false" title="${esc(pick('Where the company had roles before', 'Wo das Unternehmen früher Stellen hatte'))}">${L('Past roles', 'Frühere')}</button></span></span></div></details></div>` : ''}</div>
<p class="atlas-note atlas-strip" id="atlas-strip" hidden></p><p class="atlas-note" id="atlas-status">${L('Loading the roles…', 'Lade die Stellen …')}</p>
<details class="atlas-shape${SHAPE ? '' : ' shape-off'}" id="atlas-shape">${SHAPE ? `<summary><strong>${L('Shape the map to you', 'Die Karte auf Sie zuschneiden')}</strong> <span class="atlas-note">${L('optional: a few statements, your CV, and the roles and companies you mark below', 'optional: ein paar Aussagen, Ihr CV und die Stellen und Firmen, die Sie unten markieren')}</span></summary>` : `<summary><strong>${L('Display options', 'Anzeigeoptionen')}</strong></summary>`}
<div class="shape-body"><div class="personas" id="atlas-personas"></div><div class="prefs" id="atlas-prefs"></div>
<div class="shape-cv" id="atlas-cvbox"></div>
<div class="shape-save"><button type="button" class="sm" id="atlas-forget">${L('Forget everything on this device', 'Alles auf diesem Gerät vergessen')}</button> <button type="button" class="sm" id="atlas-save">${L('Save my profile as a file', 'Mein Profil als Datei speichern')}</button> <label class="atlas-note"><input type="checkbox" id="atlas-save-cv"> ${L('include my CV (as numbers)', 'mit CV (als Zahlen)')}</label> <label class="atlas-note">${L('Load a saved profile: ', 'Gespeichertes Profil laden: ')}<input type="file" id="atlas-load" accept=".json,application/json"></label></div>
<label class="shape-toggle"><input type="checkbox" id="atlas-taste"${SHAPE ? " checked" : ""}> ${L('Show how well each area fits me (bright: close to my profile, faint: far from it)', 'Zeigen, wie gut jeder Bereich zu mir passt (hell: nah an meinem Profil, blass: weit weg)')}</label>
<label class="shape-toggle"><input type="checkbox" id="atlas-all"> ${L('Show every role (otherwise at most three per employer and neighbourhood, so big employers do not crowd the map)', 'Jede Stelle zeigen (sonst höchstens drei je Arbeitgeber und Nachbarschaft, damit große Arbeitgeber die Karte nicht füllen)')}</label></div></details></div>
<div class="atlas-side"><div class="atlas-area" id="atlas-area"></div><div class="atlas-bar" style="margin:0"><strong id="atlas-in">${L('In the lens', 'In der Lupe')}</strong><button type="button" class="sm" id="atlas-shuffle">${L('Another sample', 'Andere Stichprobe')}</button></div>
<ul class="atlas-list" id="atlas-list"></ul>
<p class="atlas-note">${L('Big employers do not crowd the sample: roles are drawn with a weight that falls with the number of roles the employer has in the lens.' + (SHAPE ? ' ▲ more like this, ● ignore, ▼ less like this. Marks stay on this device and carry over to Match me.' : ''), 'Große Arbeitgeber verdrängen die Stichprobe nicht: Die Auswahl gewichtet nach der Zahl der Stellen des Arbeitgebers in der Lupe.' + (SHAPE ? ' ▲ mehr davon, ● ignorieren, ▼ weniger davon. Markierungen bleiben auf diesem Gerät und gelten auch in „Passende Stellen für mich“.' : ''))}</p></div></div>`;
const $ = (id) => mount.querySelector('#' + id);
const hookEv = new EventTarget(), hk = { filter: null, mask: null, ownLabels: !!(cfg.atlas_links && cfg.atlas_links.module) && (mount.dataset.mode || 'roles') !== 'geo', own: false };   // ownLabels: with a site module the map draws no area names of its own from the first frame, so they are not swapped for the module's when it arrives   // the module hook's events and settings (see hook below)
function emit(t, d) { hookEv.dispatchEvent(new CustomEvent(t, { detail: d })); }
if (window.matchMedia && window.matchMedia('(max-width: 720px)').matches) $('atlas-fieldbox').open = false;

// ---- data
const VECTORS_MISSING = L('The atlas needs the match vectors and the map layout: run jobcrawl embed, jobcrawl map and jobcrawl publish.', 'Die Atlas braucht die Bedeutungsvektoren und das Kartenlayout: jobcrawl embed, jobcrawl map und jobcrawl publish ausführen.');
if (!(await fetch(dataUrl('match/match-vec.json'), { method: 'HEAD' }).catch(() => null))?.ok) { $('atlas-status').innerHTML = VECTORS_MISSING; throw new Error('no match-vec.json in the data folder'); }
// The role vectors (match-vec.bin) are the biggest file and the map does not need them to appear: they are fetched after the first paint
// (loadVectors below); until then the vector-based parts (nearest-role labels, marks, the lens centre) see zeros.
const fetchVectors = () => Promise.all([fetch(dataUrl('match/match-vec.bin')).then((r) => r.arrayBuffer()), fetch(dataUrl('match/company-vec.json')).then((r) => r.json()).then((j) => fetch(dataUrl('match/company-vec.bin')).then((r) => r.arrayBuffer()).then((b) => ({ slugs: j.slugs, vec: new Int8Array(b) }))).catch(() => null)]);   // started after the first paint
// First paint first: config paint_file (match/atlas-paint.json, when the builder writes it) holds the roles' ids in board order and their
// employers' slugs, so jobs-index.json (titles, links) comes after the first paint (lateData below); without it, as before
const [vj, at, pk] = await Promise.all([fetch(dataUrl('match/match-vec.json')).then((r) => r.json()), fetch(dataUrl('match/match-attrs.json')).then((r) => r.json()),
  cfg.paint_file ? fetch(dataUrl(cfg.paint_file)).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null]);
const packed = !!(pk && pk.ids && pk.ids.length === at.a.length);
const rows = packed ? pk.ids.map((id, i) => [id, '', '', '', pk.co[i] >= 0 ? pk.cos[pk.co[i]] : '']) : await fetch(dataUrl('jobs-index.json')).then((r) => r.json());
let rowsReady = !packed;
const loadRows = () => (rowsReady ? null : fetch(dataUrl('jobs-index.json')).then((r) => r.json()).then((full) => { const by = new Map(full.map((r) => [r[0], r])); rows.forEach((r, i) => { const f = by.get(r[0]); if (f) rows[i] = f; }); rowsReady = true; }));
const ix = makeIndex({ n: rows.length, avgdl: 1, ids: rows.map((r) => r[0]), len: [], idf: {}, post: {} }, vj, at, new Int8Array(vj.ids.length * vj.dim), null);   // zero vectors until loadVectors, neighbours until loadGraph
// neighbours (after the first paint): 32 bits per slot when the graph says so (nb_bits 32, role-nb32.bin, empty slot 0xFFFFFFFF), else the 16-bit file (empty slot 65535)
const loadGraph = () => fetch(dataUrl('match/role-graph.json')).then((r) => r.json()).then(async (g0) => {
  const w32 = g0.nb_bits === 32, b = await fetch(dataUrl('match/' + (w32 ? (g0.nb_file || 'role-nb32.bin') : 'role-nb.bin'))).then((r) => r.arrayBuffer());
  const g2 = makeIndex({ n: rows.length, ids: rows.map((r) => r[0]) }, vj, at, ix.vec, { ...g0, nb: w32 ? new Uint32Array(b) : new Uint16Array(b), nbEmpty: w32 ? 0xFFFFFFFF : 65535 });
  for (const k of ['dupKey', 'dupSize', 'nbOf', 'dupsOf']) ix[k] = g2[k];
}).catch(() => null);
const D = ix.dim, N = ix.n, have = []; for (let i = 0; i < N; i++) if (ix.vrow[i] >= 0) have.push(i);
const X = new Float32Array(have.length * D);
let vecReady = false; const vecHooks = [];
const onVectors = (fn) => { if (vecReady) fn(); else vecHooks.push(fn); };
function fillVectors(vb) {
  ix.vec = new Int8Array(vb);
  have.forEach((i, k) => { let n = 0; for (let d = 0; d < D; d++) { const x = ix.vec[ix.vrow[i] * D + d]; X[k * D + d] = x; n += x * x; } n = Math.sqrt(n) || 1; for (let d = 0; d < D; d++) X[k * D + d] /= n; });
  vecReady = true;
}

// ---- layers from the network layout
// optional company texts for the cards: config company_texts, a file in the data folder ({slug: [text, ...]})
// the role page loads the company texts and types after the first paint (cards and the other views); the company and geography pages before it (they filter and colour by them)
const ROLE_PAGE = (mount.dataset.mode || 'roles') === 'roles';
let coRows = {}; const loadCoRows = () => (cfg.company_texts ? fetch(dataUrl(cfg.company_texts)).then((r) => r.json()).then((d) => { coRows = d || {}; }).catch(() => null) : null);
if (!ROLE_PAGE) await loadCoRows();
// each role's function (family.function), second function, domain and level (jobcrawl functions), with the names and colours of config.json:
// the same labels and colours as the job board
let RF = null, rfP = null; const loadRF = () => rfP || (rfP = cfg.functions ? fetch(dataUrl(cfg.functions.file || 'match/role-functions.json')).then((r) => (r.ok ? r.json() : null)).then((d) => { RF = d; }).catch(() => null) : null);   // the cards' tags: after the first paint
const FN = new Map(((cfg.functions || {}).functions || []).concat((cfg.functions || {}).families || []).map((f) => [f.id, f]));
const DOM = new Map((cfg.domains || []).map((d) => [d.id, d]));
// each company's type (what it does: the company counterpart of a role's function), domain, stage and the family it hires for (jobcrawl
// companies); the geography's dots take their colour from it, by the chosen axis
let CT = null; const loadCT = () => (cfg.company_types ? fetch(dataUrl(cfg.company_types.file || 'match/company-types.json')).then((r) => (r.ok ? r.json() : null)).then((d) => { CT = d; }).catch(() => null) : null);
if (!ROLE_PAGE) await loadCT();
const CTYPE = new Map(((cfg.company_types || {}).types || []).map((t) => [t.id, t]));
const CSTAGE = new Map(((cfg.company_types || {}).stages || []).map((t) => [t.id, t]));
const UNCLASSIFIED = { key: '', label: { en: 'Not classified yet', de: 'Noch nicht eingeordnet' }, color: '#94a3b8' };
function coInfo(slug, by) {
  const v = CT && CT.ids && CT.ids[slug]; if (!v) return UNCLASSIFIED;
  const d = by === 'domain' ? DOM.get(v[3]) : by === 'hiring' ? FN.get(v[6]) : CTYPE.get(v[0]);
  return d ? { key: d.id, label: d.label, color: d.color || '#94a3b8' } : UNCLASSIFIED;
}
const fnTag = (id, cls = '') => { const f = FN.get(id); return f ? `<span class="fn-tag${cls}" style="--c:${esc(f.color || '#888')}">${esc(pick(f.label.en, f.label.de))}</span>` : ''; };
function roleTags(id) {
  const v = RF && RF.ids && RF.ids[id]; if (!v) return '';
  const d = DOM.get(v[3]);
  return `<div class="fn-tags">${fnTag(v[0])}${v[1] ? fnTag(v[1], ' fn-hybrid') : ''}${d ? `<span class="dom-tag" style="--c:${esc(d.color)}">${esc(pick(d.label.en, d.label.de))}</span>` : ''}</div>`;
}
let CVEC = null;   // the company vectors (company-vec.*) come with the role vectors, after the first paint
const LAY = await fetch(dataUrl('match/atlas-layout.json')).then((r) => (r.ok ? r.json() : null)).catch(() => null);
if (!LAY) { $('atlas-status').innerHTML = L('The map layout is not published yet.', 'Das Kartenlayout ist noch nicht veröffentlicht.'); throw new Error('no atlas-layout.json'); }
const pos = new Int32Array(N).fill(-1); have.forEach((i, k) => { pos[i] = k; });
const unit = (v) => { let t = 0; for (let d = 0; d < D; d++) t += v[d] * v[d]; t = Math.sqrt(t) || 1; return Float32Array.from(v, (x) => x / t); };
const vecOf = (i) => X.subarray(pos[i] * D, pos[i] * D + D);
const idIndex = new Map(ix.ids.map((id, i) => [id, i]));
// a role's age in days: its publication date (else the day first seen; match-attrs.json dates), counted from today in local time; Infinity when unknown
const AGE = (() => { const a = new Float64Array(N).fill(Infinity), d = at.dates; if (!d || !d.base || !Array.isArray(d.ago)) return a;
  const [y, m, dd] = d.base.split('-').map(Number), t = new Date(), days = Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.UTC(y, m - 1, dd)) / 864e5);
  for (let i = 0; i < N; i++) { const g = d.ago[i]; if (g >= 0) a[i] = Math.max(0, days + g); } return a; })();
// the weight of a new role: 1 today, 0.45 this week, 0.18 this month, 0 older (drawn as before)
const wAge = (a) => (a < 1 ? 1 : a < 7 ? 0.45 : a < 30 ? 0.18 : 0), wOf = (i) => wAge(AGE[i]);
// the same for the timeline's layer (tlLayer): its entities carry their age (e.a) and weight (e.w) instead of a role index
const wE = (e) => (e.past ? e.w : wOf(e.idx[0])), ageE = (e) => (e.past ? e.a : AGE[e.idx[0]]);
function roleLayer(R = LAY.roles, scope = ANY) {
  const ents = [], mapped = [];
  R.ids.forEach((id, k) => { const i = idIndex.get(id); if (i !== undefined) { ents.push({ id, idx: [i], x: R.x[k], y: R.y[k], c1: R.c1[k], c2: R.c2[k], hidden: R.rep ? R.rep[k] >= 0 : false }); if (pos[i] >= 0) mapped.push(ents.length - 1); } });
  // roles that came after the layout: the mean position of their 8 nearest mapped roles, and the most common group among them
  // only roles newer than the whole layout (not in the worldwide map) and inside this map's region are placed here
  const inLayout = new Set(LAY.roles.ids); let placed = 0;
  for (const i of have) { if (!vecReady || inLayout.has(ix.ids[i]) || (ix.attrs[i][0] >> scope & 1) !== 1) continue; const v = vecOf(i), best = [];
    for (const k of mapped) { const w = ents[k], u = vecOf(w.idx[0]); let s = 0; for (let d = 0; d < D; d++) s += v[d] * u[d]; if (best.length < 8 || s > best[best.length - 1][0]) { best.push([s, k]); best.sort((a, b) => b[0] - a[0]); if (best.length > 8) best.pop(); } }
    const mode = (f) => { const c = new Map(); best.forEach(([, k]) => c.set(ents[k][f], (c.get(ents[k][f]) || 0) + 1)); return [...c].sort((a, b) => b[1] - a[1])[0][0]; };
    ents.push({ id: ix.ids[i], idx: [i], x: best.reduce((t, [, k]) => t + ents[k].x, 0) / best.length, y: best.reduce((t, [, k]) => t + ents[k].y, 0) / best.length, c1: mode('c1'), c2: mode('c2'), late: true }); placed++; }
  // roles that share an exact layout point (near-identical postings, or clamped to the edge) are spread deterministically, a sunflower by index around the point,
  // so they do not stack into one bar or one hot spot (13,912 roles shared a spot on 1 Dec)
  // the deck's spread(): points the layout clamped to the frame edge share one edge group, the others group on a 0.0004 grid; a group's members take a sunflower around
  // its centre (an edge group's centre is pulled inside to 0.025..0.975), step 0.0012 * sqrt(index)
  const spot = new Map(); ents.forEach((e) => { const key = (e.x >= 1 || e.x <= 0 || e.y >= 1 || e.y <= 0) ? 'edge' + (e.x >= 1 ? 'R' : e.x <= 0 ? 'L' : e.y >= 1 ? 'B' : 'T') : Math.round(e.x / 0.0004) + ':' + Math.round(e.y / 0.0004); let g = spot.get(key); if (!g) spot.set(key, g = []); g.push(e); });
  for (const [key, g] of spot) { if (g.length < 2) continue; let cx = g.reduce((t, e) => t + e.x, 0) / g.length, cy = g.reduce((t, e) => t + e.y, 0) / g.length;
    if (key.startsWith('edge')) { cx = Math.min(0.975, Math.max(0.025, cx)); cy = Math.min(0.975, Math.max(0.025, cy)); }
    g.forEach((e, n) => { const r = 0.0012 * Math.sqrt(n), a = n * 2.39996; e.x = cx + r * Math.cos(a); e.y = cy + r * Math.sin(a); }); }
  return { kind: 'roles', ents, n: ents.length, regions: R.regions, hoods: R.hoods, links: R.links, placed };
}
function companyLayer() {
  const C = LAY.companies, byCo = new Map(); rows.forEach((r, i) => { if (pos[i] >= 0 && r[4]) { if (!byCo.has(r[4])) byCo.set(r[4], []); byCo.get(r[4]).push(i); } });
  // every catalogue company, also those without open roles (placed from their own profile text); their vector for marks:
  // the centre of their roles, or else their profile vector (company-vec)
  const ents = C.slugs.map((slug, k) => { const idx = byCo.get(slug) || [];
    return { id: 'co:' + slug, slug, name: slugWords(C.names ? C.names[k] : (idx.length ? rows[idx[0]][2] : slug)), mf: C.main_family ? C.main_family[k] : null, about: C.about ? C.about[k] : '', field: C.field ? C.field[k] : '', idx, vec: null, x: C.x[k], y: C.y[k], c1: C.c1[k], c2: C.c1[k], pos: C.pos_src ? C.pos_src[k] || '' : '' }; });   // pos: how the position was found (roles / text / fallback / partners / lists / domain); the last three are weak
  // the vector of a company: the centre of its roles, or else its profile vector (company-vec); set when the vectors are in
  onVectors(() => {
    const cv0 = new Map(); if (CVEC) CVEC.slugs.forEach((slug, k) => { const v = new Float32Array(D); for (let d = 0; d < D; d++) v[d] = CVEC.vec[k * D + d]; cv0.set(slug, unit(v)); });
    ents.forEach((e) => { if (e.idx.length) { const sum = new Float32Array(D); e.idx.forEach((i) => { const v = vecOf(i); for (let d = 0; d < D; d++) sum[d] += v[d]; }); e.vec = unit(sum); } else e.vec = cv0.get(e.slug) || null; });
  });
  ents.forEach((e) => { e.f = new Float32Array(ix.fields.length); e.idx.forEach((i) => ix.fields.forEach((f, q) => { if (ix.attrs[i][4] >> q & 1) e.f[q] += 1 / e.idx.length; })); });
  return { kind: 'companies', ents, n: ents.length, regions: C.regions, hoods: C.regions, links: C.links || [] };
}
// per_scope only: one role map per region filter with enough roles (built separately, so a smaller area spreads over the whole map);
// filters without a map of their own use the next larger one and only hide what is outside
const roleMaps = new Map();
let worldMap = null;
function roleMapFor(scope) {
  if (!perScope) return worldMap || (worldMap = roleLayer(LAY.roles, ANY));   // one map: every filter shows the worldwide layout
  for (let s0 = scope; s0 < cfg.scopes.length; s0++) { const name = cfg.scopes[s0].id, R = s0 === ANY ? LAY.roles : (LAY.scopes || {})[name];
    if (R) { if (!roleMaps.has(name)) roleMaps.set(name, roleLayer(R, s0)); return roleMaps.get(name); } }
  return roleLayer();
}
const layers = { roles: roleMapFor(pageScope), companies: companyLayer() };
let coEnts = [];   // companies with a vector; filled when the vectors are in
onVectors(() => { coEnts = layers.companies.ents.filter((e) => e.vec); });
const coBy = new Map(layers.companies.ents.map((e) => [e.slug, e]));   // a company's entity by its slug (the link between the views)

// ---- the role timeline (optional): when each role was on the board. match/role-timeline.json and .bin (16-byte records, little
// endian: x, y, c1, sc, tg, fa, la; times in minutes after t0), the names in role-timeline-names-NNN.json. Without the files: as before.
const DAY = 1440, EMBER = 30 * DAY;   // minutes; a role last seen this long before the scrubbed time still shows, fading
const TIMELINE_ON = false;   /* the scrubber is off until the board is stable: the data was reshaped too much for a past time to read as change on one map; set true to bring it back */
const TLJ = TIMELINE_ON && cfg.timeline ? await fetch(dataUrl(cfg.timeline)).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;   // config.json names it when published
const TLBIN = TLJ && TLJ.version === 1 ? await fetch(dataUrl('match/role-timeline.bin')).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null;
const TLN = TLBIN && TLBIN.byteLength === TLJ.n * 16 ? TLJ.n : 0;
const TLX = new Uint16Array(TLN), TLY = new Uint16Array(TLN), TLC = new Uint8Array(TLN), TLS = new Uint8Array(TLN), TLG = new Uint16Array(TLN), TLF = new Uint32Array(TLN), TLL = new Uint32Array(TLN);
if (TLN) { const dv = new DataView(TLBIN); for (let r = 0; r < TLN; r++) { const o = r * 16; TLX[r] = dv.getUint16(o, true); TLY[r] = dv.getUint16(o + 2, true); TLC[r] = dv.getUint8(o + 4); TLS[r] = dv.getUint8(o + 5); TLG[r] = dv.getUint16(o + 6, true); TLF[r] = dv.getUint32(o + 8, true); TLL[r] = dv.getUint32(o + 12, true); } }
// the crawl rounds: the distinct first and last sighting times; times within 30 minutes of each other are one round (its last time)
const TL = (() => { if (!TLN) return null; let end = 0, start = Infinity; for (let r = 0; r < TLN; r++) { end = Math.max(end, TLL[r]); start = Math.min(start, TLF[r]); }
  const tv = new Uint32Array(2 * TLN); tv.set(TLF, 0); tv.set(TLL, TLN); tv.sort(); const rounds = [];
  for (const t of tv) { if (!rounds.length || t - rounds[rounds.length - 1] > 30) rounds.push(t); else rounds[rounds.length - 1] = t; }
  if (rounds.length < 2) return null;   // one crawl round: nothing to scrub
  // the steps: the rounds (span up to 14 days, at most 200 rounds), else days (up to 60), every 2 days (180), weekly (400), monthly
  const S = (end - start) / DAY, t0 = Date.parse(TLJ.t0), kind = S <= 14 && rounds.length <= 200 ? 'round' : S <= 60 || S <= 14 ? 'day' : S <= 180 ? 'day2' : S <= 400 ? 'week' : 'month', steps = [];
  if (kind === 'round') steps.push(...rounds);
  else if (kind === 'month') { const d = new Date(t0 + start * 60000); for (let y = d.getUTCFullYear(), m = d.getUTCMonth(); ; m++) { const t = (Date.UTC(y, m, 1) - t0) / 60000; if (t >= end) break; if (t >= start) steps.push(t); } }
  else { const step = kind === 'day' ? DAY : kind === 'day2' ? 2 * DAY : 7 * DAY; for (let t = start; t < end; t += step) steps.push(t); }
  if (steps[steps.length - 1] !== end) steps.push(end);   // the last step is now
  return { n: TLN, t0, start, end, kind, steps, scopes: TLJ.scopes, fields: TLJ.fields, shard: TLJ.names_shard || 2000 }; })();
// tm: the scrubbed time (minutes after t0); at the end (now) the map is the one without a timeline
const scrub = { idx: TL ? TL.steps.length - 1 : 0, tm: TL ? TL.end : 0 };
let tlLast = null, lastHeat = null, tlTimer = null;

// ---- taste: marks, statements and a CV, shared with Match me through this browser's storage (numbers only, never the CV text)
const prefDefs = (await fetch(dataUrl('match/match-prefs.json')).then((r) => (r.ok ? r.json() : { prefs: [] })).catch(() => ({ prefs: [] }))).prefs.map((p) => ({ ...p, v: Float32Array.from(p.v) }));
const getJ = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch (e) { return d; } };
const setJ = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* this page only */ } };
let prefVals = getJ(K.prefs, {}), cvEmb = getJ(K.cv, null);
let taste = null;
let personaVecs = PF.personaVectors(ix, rows);   // again when the titles and vectors are in
function computeTaste() {
  if (!SHAPE) { taste = null; return; }   // no profile on this page
  const items = [], extra = [], bad = new Map(), empStars = new Map();
  for (const [id, r] of Object.entries(ratings)) {
    const w = tasteWeight(r);
    if (id.startsWith('co:')) { const slug = id.slice(3), e = coEnts.find((c) => c.slug === slug); if (e && w) { extra.push({ w, vec: e.vec, co: slug }); if (w < 0) bad.set(slug, 1); } continue; }
    const i = idIndex.get(id); if (i === undefined) continue;
    if (w !== null) items.push({ i, w, coW: r.company ? (r.company - 3) / 2 : undefined });
    if (r.company) { const k = rows[i][4]; empStars.set(k, [...(empStars.get(k) || []), r.company]); }
  }
  for (const [k, v] of empStars) { const avg = v.reduce((a, b) => a + b, 0) / v.length; if (avg < 3) bad.set(k, Math.max(bad.get(k) || 0, Math.min(1, (3 - avg) / 2))); }
  for (const x of PF.personaExtras(personaVecs)) extra.push(x);
  const prefs = prefDefs.map((p) => ({ ...p, val: prefVals[p.id] || 0 }));
  const cv = cvEmb && cvEmb.on !== false && cvEmb.v ? cvEmb.v : null;
  const signals = items.filter((x) => x.w).length + extra.length + prefs.filter((p) => p.val).length + (cv ? 3 : 0);
  if (!signals) { taste = null; return; }
  const { space, sc } = tasteScores(ix, { items, extra, cvEmbedding: cv, coKey: (i) => rows[i][4], coupling: 0.15, badCompanies: bad, prefs });
  taste = { pos: sc.pos, pen: sc.pen, positive: space.areas.length > 0 || prefs.some((p) => p.val), signals };
}
function renderPersonas() {
  const chosen = PF.chosenPersonas(), w = PF.personaWeight();
  $('atlas-personas').innerHTML = `<span>${L('Start from (optional, up to two):', 'Ausgangspunkt (optional, bis zu zwei):')}</span>` + PF.personas().filter((p) => personaVecs[p.id]).map((p) => `<button type="button" data-persona="${p.id}" aria-pressed="${chosen.includes(p.id)}">${L(p.label.en, p.label.de)}</button>`).join('')
    + (chosen.length ? ` <span class="atlas-note">${w ? L(`its pull: ${Math.round(w / PF.START_WEIGHT * 100)} %, fading as you mark and explore`, `Sog: ${Math.round(w / PF.START_WEIGHT * 100)} %, schwindet, je mehr Sie markieren und erkunden`) : L('faded: your marks lead now', 'verblasst: jetzt führen Ihre Markierungen')}</span>` : '');
}
function renderPrefs() {
  $('atlas-prefs').innerHTML = prefDefs.length ? prefDefs.map((p) => `<span class="pa">${L(p.a[0], p.a[1])}</span><span class="pref5" data-p="${p.id}" role="group">${[2, 1, 0, -1, -2].map((v) => `<button type="button" data-v="${v}" class="${(prefVals[p.id] || 0) === v && v !== 0 ? 'on' : ''}" aria-pressed="${(prefVals[p.id] || 0) === v}" title="${v === 0 ? (isDe() ? 'egal' : 'no preference') : ''}">${v === 0 ? '·' : Math.abs(v) === 2 ? '●' : '•'}</button>`).join('')}</span><span class="pb">${L(p.b[0], p.b[1])}</span>`).join('')
    : `<span class="atlas-note">${L('No statements published yet.', 'Noch keine Aussagen veröffentlicht.')}</span>`;
}
function renderCv() {
  const has = cvEmb && cvEmb.v;
  $('atlas-cvbox').innerHTML = has
    ? `<label class="shape-toggle"><input type="checkbox" id="atlas-cv-on" ${cvEmb.on !== false ? 'checked' : ''}> ${L('Include my CV (read on this device; only its numbers are kept, not the text)', 'Meinen CV einbeziehen (auf diesem Gerät gelesen; nur seine Zahlen bleiben gespeichert, nicht der Text)')}</label><button type="button" class="sm" id="atlas-cv-forget">${L('Forget my CV', 'CV vergessen')}</button>`
    : `<textarea id="atlas-cv-text" ${`placeholder="${esc(isDe() ? 'Optional: CV oder ein paar Zeilen zu Ihrer Arbeit einfügen' : 'Optional: paste your CV or a few lines about your work')}"`}></textarea><label class="atlas-note">${L('or a CV file (PDF or text, read on this device): ', 'oder eine CV-Datei (PDF oder Text, auf diesem Gerät gelesen): ')}<input type="file" id="atlas-cv-file" accept=".pdf,.txt,.md,application/pdf,text/plain"></label><div><button type="button" class="sm" id="atlas-cv-read">${L('Read it with the model (about 200 MB, once)', 'Mit dem Modell lesen (ca. 200 MB, einmalig)')}</button> <span class="atlas-note" id="atlas-cv-status"></span></div>`;
}
renderPersonas(); renderPrefs(); renderCv(); computeTaste();

// ---- state, view and drawing
const st = { branches: new Set(['now', 'file']), all: false, mode: 'roles', scope: pageScope, size: 0, fields: new Set(), lens: { x: 0.5, y: 0.5 }, sample: [], open: new Set(), z: { s: 1, cx: 0.5, cy: 0.5 } };
const fieldSum = () => { const on = [...st.fields]; $('atlas-fields-sum').innerHTML = `<span>${L('Fields', 'Fachgebiete')}</span> <span class="atlas-note">${on.length ? esc(on.map(fieldLabel).join(', ')) : L('all (click to narrow the map to some)', 'alle (zum Eingrenzen öffnen)')}</span>`; };
fieldSum();
// the fields as buttons: the first 14 (the profile's own fields come first), the rest behind a "more" button, so the map stays in sight
const FIELDS_SHOWN = 14;
$('atlas-fields').innerHTML = ix.fields.map((f, i) => `<button type="button" data-f="${esc(f)}" aria-pressed="false"${i >= FIELDS_SHOWN ? ' class="more" hidden' : ''}>${esc(fieldLabel(f))}</button>`).join('')
  + (ix.fields.length > FIELDS_SHOWN ? `<button type="button" class="fields-more" aria-expanded="false">${L(`+ ${ix.fields.length - FIELDS_SHOWN} more`, `+ ${ix.fields.length - FIELDS_SHOWN} weitere`)}</button>` : '');
$('atlas-fields').addEventListener('click', (e) => { const b = e.target.closest('.fields-more'); if (!b) return; e.stopImmediatePropagation(); const open = b.getAttribute('aria-expanded') !== 'true';
  $('atlas-fields').querySelectorAll('button.more').forEach((x) => { x.hidden = !open; }); b.setAttribute('aria-expanded', String(open)); b.innerHTML = open ? L('fewer', 'weniger') : L(`+ ${ix.fields.length - FIELDS_SHOWN} more`, `+ ${ix.fields.length - FIELDS_SHOWN} weitere`); }, true);
let W = 900, H = 640, BW = 900, BH = 640;      // the logical canvas (the stage's size); the map box BW x BH inside it: positions, labels and pointer maps are in these units; the canvas store is k times larger
const cv = $('atlas-cv'), g = cv.getContext('2d'), css = (n, fb = '#888') => getComputedStyle(document.body).getPropertyValue(n).trim() || fb;
const stage = cv.parentElement, fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
// the largest 900:640 box inside W x H, centred: the map is drawn in it, undistorted
function setMap(w, h) { W = w; H = h; const u0 = Math.min(W / 900, H / 640); BW = 900 * u0; BH = 640 * u0; }
// W x H follows the stage: the height is clamp(420 px, the window's height less 140 px, 0.62 x the width); on a phone (under 600 px wide) 58 % of the window's height (380 to 620 px); in full screen the stage's own size
function fitView() { const w = Math.round(stage.clientWidth); if (!w) return; const full = fsEl() === stage;
  const h = full ? Math.round(stage.clientHeight) : w < 600 ? Math.max(380, Math.min(620, Math.round(window.innerHeight * 0.58))) : Math.max(420, Math.min(window.innerHeight - 140, Math.round(w * 0.62)));
  setMap(w, Math.max(1, h)); cv.style.height = H + 'px'; }
// a size change: relayout and redraw; the zoom and the centre stay
// (the geography keeps its span in degrees: the panel beside the map arrives after the first draw and narrows the stage, and a deep link's
// #v=lat,lon,deg came back 20 % closer on every load)
let relaid = 0; const relayout = () => { cancelAnimationFrame(relaid); relaid = requestAnimationFrame(() => { const w0 = W, h0 = H, d0 = st.mode === 'geo' && GEO && geoUni() ? geoDeg() : 0; fitView();
  if (W !== w0 || H !== h0) { if (d0 > 0) { const d1 = geoDeg(); if (d1 > 0) st.z = { ...st.z, s: Math.max(1, Math.min(maxZoom(), st.z.s * d1 / d0)) }; } draw(); } }); };
fitView();
// the backing store follows the screen's pixel density (k = device pixel ratio, at most 3); everything is drawn in logical units
function sizeCanvas() { const k = Math.min(3, window.devicePixelRatio || 1), w = Math.round(W * k), h = Math.round(H * k); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } g.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0); }
sizeCanvas();
const lay = () => { const Ly = st.mode === 'geo' ? geoLay() : st.mode === 'roles' && TL && scrub.tm < TL.end ? tlLayer(scrub.tm) : layers[st.mode]; if (Ly) { HR = Ly.regions || null; HD = Ly; } return Ly; };
const roleVisible = (i) => (ix.attrs[i][0] >> st.scope & 1) === 1 && (!st.fields.size || [...st.fields].some((f) => ix.attrs[i][4] >> ix.fields.indexOf(f) & 1)) && (!hk.filter || hk.filter(i));
const visibleRoles = (e) => e.idx.filter(roleVisible);
function tw(r) { if (r.vote !== undefined) return r.vote; const v = []; if (r.role) v.push((r.role - 3) / 2); if (r.interest) v.push((r.interest - 3) / 2); if (r.apply !== undefined) v.push(r.apply); return v.length ? Math.sign(v.reduce((a, b) => a + b, 0)) : null; }
const voteOf = (id) => (ratings[id] ? tw(ratings[id]) : null);
// map units (0..1, from the layout) to canvas pixels and back; s is the zoom, (cx, cy) the map point in the middle of the canvas
const sx = (x) => (x - st.z.cx) * st.z.s * BW + W / 2, sy = (y) => (y - st.z.cy) * st.z.s * BH + H / 2;
const ux = (px) => (px - W / 2) / (st.z.s * BW) + st.z.cx, uy = (py) => (py - H / 2) / (st.z.s * BH) + st.z.cy;
// One hue per region. Regions that lie next to each other on the map get neighbouring hues, and the hues are spread evenly over the whole
// wheel: the regions are put on a closed tour of their centres (nearest neighbour, then 2-opt) and the k-th region of the tour gets hue
// 360 k / n. Similar areas so read as related colours, and across the map the colours still vary widely. HR is the layout being drawn.
// the 16 families' colours by their English name (light, dark): OKLCH, lightness 0.55 / 0.66 (light) and 0.70 / 0.80 (dark), chroma 0.13 / 0.12; the hues
// are spread so that families next to each other on the map differ most (worst neighbouring pair: CVD delta E 10.5 light, 8.4 dark; normal vision 18.8 / 15.6)
const PRINT_FAMILIES = {
  'Software & Data': ['#0079b3', '#4fa8e1'], 'IT & Cybersecurity': ['#d57356', '#ffa287'], 'Systems & Mission Engineering': ['#b98917', '#e4b65c'],
  'Electronics & RF': ['#00a3c2', '#4fd0f1'], 'Optics, Photonics & Quantum': ['#9b5295', '#c882c2'], 'Mechanical & Structures': ['#a87bd0', '#d3a9fa'],
  'Propulsion & Thermal': ['#008282', '#00b5b5'], 'Manufacturing & Production': ['#a75c00', '#d58b4b'], 'Test & Verification': ['#7c7400', '#aaa23f'],
  'Quality & Product Assurance': ['#ce6e9a', '#f99dc5'], 'Supply Chain & Procurement': ['#7ca142', '#a8cc76'], 'Facilities & EHS': ['#00ab8a', '#5dd7b6'],
  'Programmes, Projects & Product': ['#298646', '#63b376'], 'Business, Sales & Communications': ['#6b64ba', '#9793e6'],
  'Corporate, Finance & People': ['#b04d59', '#df7e86'], 'Research & Academia': ['#6690e1', '#9bbeff'],
};
// the screen takes each family's hue from it too (the same hue on the role and the company map and in print; lightness and chroma stay the theme's)
const FAMILY_HUE = (() => { const o = {}; for (const [nm, [hx]] of Object.entries(PRINT_FAMILIES)) { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hx.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), q = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  o[nm] = (Math.atan2(0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * q, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * q) * 180 / Math.PI + 360) % 360; } return o; })();
const famHue = (r) => (r && r.label && Number.isFinite(FAMILY_HUE[r.label[0]]) ? FAMILY_HUE[r.label[0]] : null);
let HR = null; const hueTabs = new WeakMap();
let XP = null;   // the print options while a print image is drawn (renderPrint; the geography's colours read it)
// print geography: one level everywhere, the country: its shade and its number are all its open roles (placed in it, and those known only by the
// country); Germany's states are drawn in their country's shade, and the hotspot states and cities are named with the roles placed in them
const printCountryVal = (cc) => { const u = PA.n.get('country:' + cc); return (u ? u.n : 0) + ((PA.D && PA.D.coOnly && PA.D.coOnly[cc]) || 0); };
const printGeoVal = (s) => { const u = paUnit(s); if (!u) return 0; return printCountryVal(paLevelOf(s) === 'country' ? String(u.id) : String(s.id).slice(0, 2)); };   // a state shows its country's number (one level everywhere)
function hueTable(regs) {
  let t = hueTabs.get(regs); if (t) return t;
  const n = regs.length, P = regs.map((r) => r.xy || [0, 0]), d = (a, b) => Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1]);
  const tour = [0], left = new Set(regs.map((_, i) => i)); left.delete(0);
  while (left.size) { const cur = tour[tour.length - 1]; let b = -1, bd = Infinity; for (const j of left) { const x = d(cur, j); if (x < bd) { bd = x; b = j; } } tour.push(b); left.delete(b); }
  for (let imp = true, pass = 0; imp && pass < 40; pass++) { imp = false;
    for (let i = 0; i < n - 2; i++) for (let j = i + 2; j < n; j++) { const a = tour[i], b = tour[i + 1], c = tour[j], e = tour[(j + 1) % n]; if (a === e) continue;
      if (d(a, c) + d(b, e) < d(a, b) + d(c, e) - 1e-9) { for (let l = i + 1, r = j; l < r; l++, r--) [tour[l], tour[r]] = [tour[r], tour[l]]; imp = true; } } }
  const turns = n >= 16 ? 2 : 1;   // many regions: the wheel is walked twice, so far-apart regions can share a hue and neighbours differ more
  t = new Array(n); tour.forEach((r, k) => { t[r] = (20 + 360 * turns * k / n) % 360; }); hueTabs.set(regs, t); return t;
}
// the geography view keeps the plain wheel (c * 137.508): its colours are a density ramp given as a pseudo region index (hueC)
// a group that carries its own hue (a function map: the functions file's family hue) keeps it, so the board and the map show one colour per family
const hue = (c) => (HR && HD && HD.kind !== 'geo' && Number.isInteger(c) && c < HR.length ? (Number.isFinite(HR[c].hue) ? HR[c].hue : famHue(HR[c]) ?? hueTable(HR)[c]) : (c * 137.508) % 360);
// Inside a region the hue drifts from one neighbourhood to the next (up to +-45 degrees, by the angle of the neighbourhood around the
// region's centre), so a large region is a spread of related colours and not one flat area. HD is the layout being drawn.
let HD = null; const shiftTabs = new WeakMap();
function hoodShifts(Ly) {
  let t = shiftTabs.get(Ly); if (t) return t;
  const hoods = Ly.hoods || [], reg = new Map(), by = new Map();
  for (const e of Ly.ents) if (e.c2 >= 0 && e.c2 < hoods.length && !reg.has(e.c2)) reg.set(e.c2, e.c1);
  reg.forEach((c, h) => { if (!by.has(c)) by.set(c, []); by.get(c).push(h); });
  t = new Float32Array(hoods.length);
  // functions with their own hue: the shift is their hue against their family's
  if (hoods.some((h) => Number.isFinite(h.hue))) { reg.forEach((c, h) => { const a = hoods[h].hue, b = Ly.regions[c] && Ly.regions[c].hue; if (Number.isFinite(a) && Number.isFinite(b)) t[h] = ((a - b + 540) % 360) - 180; }); shiftTabs.set(Ly, t); return t; }
  by.forEach((hs, c) => { const m = hs.length; if (m < 2) return;
    const C0 = (Ly.regions[c] && Ly.regions[c].xy) || [0, 0], S = Math.min(45, 14 + 4 * m), ang = (h) => { const q = hoods[h].xy || C0; return Math.atan2(q[1] - C0[1], q[0] - C0[0]); };
    hs.sort((a, b) => ang(a) - ang(b)); hs.forEach((h, k) => { t[h] = -S + 2 * S * k / (m - 1); }); });
  shiftTabs.set(Ly, t); return t;
}
const hueOf = (e) => { const t = HD && !HD.past && HD.kind !== 'geo' && !(HR && famHue(HR[e.c1]) !== null) ? hoodShifts(HD) : null;   // a job family keeps one hue (no drift inside it)
  return (hue(e.c1) + (t && e.c2 >= 0 && e.c2 < t.length ? t[e.c2] : 0) + 360) % 360; };
// region colours in OKLCH, one hue per region; at a given lightness a hue takes the largest chroma up to the target that is inside
// the sRGB gamut (binary search on C). The themes use lightness bands instead (vivid() below)
const VIVID_C = 0.19;
function oklinear(L, C, h) {
  const a = C * Math.cos(h * Math.PI / 180), b = C * Math.sin(h * Math.PI / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
}
const inGamut = (L, C, h) => oklinear(L, C, h).every((x) => x >= 0 && x <= 1);
// the largest chroma up to the target that is inside the sRGB gamut at this lightness and hue (binary search when it is clipped)
function maxChroma(L, h, target) { if (inGamut(L, target, h)) return target; let lo = 0, hi = target; for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (inGamut(L, mid, h)) lo = mid; else hi = mid; } return lo; }
function oklch(L, C, h) { return oklinear(L, C, h).map((x) => Math.round(255 * Math.max(0, Math.min(1, x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)))); }
// the most vivid colour of a hue within a lightness band: the lightness in [lo, hi] where the gamut allows the most chroma (up to
// `target`). Every hue peaks at its own lightness (yellow near 0.9, blue near 0.45), so one lightness for all would leave most
// hues pastel; a band keeps blues bright enough on black and yellows dark enough on white. Cached per whole degree.
const vividCache = new Map();
function vivid(h, lo, hi, target) {
  const k = Math.round(h) % 360 + '/' + lo + '/' + hi + '/' + target;
  if (!vividCache.has(k)) { const hh = Math.round(h) % 360; let best = [lo, 0];
    for (let L = lo; L <= hi + 1e-9; L += 0.01) { const c = maxChroma(L, hh, target); if (c > best[1] + 1e-4) best = [L, c]; }
    vividCache.set(k, oklch(best[0], best[1], hh)); }
  return vividCache.get(k);
}
// a region's colour: L a number (that lightness, the largest chroma inside the gamut) or a band [lo, hi] (the vivid colour)
const rgbCache = new Map();
const regionRgb = (c, L, target = VIVID_C) => { const h = typeof c === 'object' ? hueOf(c) : hue(c), k = h + '/' + L + '/' + target; if (!rgbCache.has(k)) { rgbCache.set(k, Array.isArray(L) ? vivid(h, L[0], L[1], target) : oklch(L, maxChroma(L, h, target), h)); } return rgbCache.get(k); };
let densAt = () => 1;      // how crowded a point's spot on screen is, relative to a typical spot (set by colourField)
// a group's name: the hand-written key term (atlas-labels.json), else its first two distinctive words
const nameOf = (r) => (r.label ? r.label[isDe() ? 1 : 0] : r.words.slice(0, 2).map((w) => w[0].toUpperCase() + w.slice(1)).join(' & '));
const leanText = (lean) => (lean || []).map(([id, sign]) => { const p = prefDefs.find((q) => q.id === id); return p ? (sign > 0 ? p.a : p.b)[isDe() ? 1 : 0] : ''; }).filter(Boolean);
let vis = [], act = [], fit = null, sel = null, hitG = null, lnk = null;   // lnk: the link to the other view (linkBuild)   // sel: the point whose card is open ({k, ly}); hitG: the screen grid of the drawn points
function grid(GW, GH, add) {      // per screen cell: sums of add(k) over visible entities in it
  const A = new Float32Array(GW * GH), Ly = lay();
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x) / W, Y0 = sy(e.y) / H; if (X0 < 0 || X0 >= 1 || Y0 < 0 || Y0 >= 1) return; A[Math.floor(Y0 * GH) * GW + Math.floor(X0 * GW)] += add(k); });
  return A;
}
// a soft blur: as many passes of a 3 x 3 box (the mean of the in-bounds neighbours). Few passes run as such; more passes run as one separable
// Gaussian of the same spread (a pass adds a variance of 2/3 per axis), cut at 3 sigma: the cost no longer grows with the passes (a fine grid when
// zoomed in needs many), and the tails stay round (a few wide boxes would give square blobs where the colour ramp shows the far tail)
function blur(A, GW, GH, passes) {
  if (passes <= 6) { for (let pass = 0; pass < passes; pass++) { const t = new Float32Array(A.length); for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let q = 0, m = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < GW && yy < GH) { q += A[yy * GW + xx]; m++; } } t[y * GW + x] = q / m; } A.set(t); } return; }
  const sg = Math.sqrt(2 * passes / 3), r = Math.ceil(3 * sg), k = new Float32Array(2 * r + 1), t = new Float32Array(A.length);
  for (let i = -r; i <= r; i++) k[i + r] = Math.exp(-i * i / (2 * sg * sg));
  gaussLine(A, t, GW, GH, 1, GW, k, r); gaussLine(t, A, GH, GW, GW, 1, k, r);
}
// the kernel k (radius r) along one axis, from S into D: n lines of len cells, step the cell stride along a line, line the stride between lines;
// near an edge the in-bounds taps are renormalised (as the box passes take the mean of the in-bounds neighbours)
function gaussLine(S, D, len, n, step, line, k, r) {
  for (let l = 0; l < n; l++) { const o = l * line;
    for (let x = 0; x < len; x++) { const a = Math.max(0, x - r), b = Math.min(len - 1, x + r); let sum = 0, w = 0;
      for (let j = a; j <= b; j++) { const kw = k[j - x + r]; sum += S[o + j * step] * kw; w += kw; }
      D[o + x * step] = sum / w; } }
}
function paint(ctx, A, GW, GH, rgb, alphaOf) {
  const small = document.createElement('canvas'); small.width = GW; small.height = GH; const sg = small.getContext('2d'), img = sg.createImageData(GW, GH);
  for (let k = 0; k < A.length; k++) { img.data[k * 4] = rgb[0]; img.data[k * 4 + 1] = rgb[1]; img.data[k * 4 + 2] = rgb[2]; img.data[k * 4 + 3] = Math.round(255 * alphaOf(A[k])); }
  sg.putImageData(img, 0, 0); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.globalAlpha = 1; ctx.drawImage(small, 0, 0, W, H);
}
// the colour themes. fieldL / pointL / dimL: the lightness bands of the field, the points and the points out of the filter (see
// vivid()); C: the chroma cap. 'light': vivid colour on the page. 'neon': aggressive colour on near black; a wider, fainter
// pass is added on top (so overlapping regions glow) and gives a halo. light: the field multiplied on the page (deep hues on white), dark ink labels on a white halo
const THEMES = {
  light: { C: 0.2, fieldL: [0.42, 0.62], pointL: 0.40, dimL: 0.65, pointA: 0.8, dimA: 0.35, fieldStrength: 0.9, multiply: true, halo: '#ffffff' },
  neon: { C: 0.2, fieldL: [0.50, 0.76], pointL: [0.74, 0.93], dimL: [0.50, 0.68], pointA: 0.9, fieldStrength: 0.36, glow: { strength: 0.06, extra: 3 }, bg: '#05060a', halo: '#05060a', linkInk: '#ffffff', areaInk: '#ffffff', subInk: '#e6e6f0', tintL: 0.92 },
};
// the theme on screen: neon on a dark page, light otherwise. The page decides in this order: data-theme="light|dark" on the
// root element, data-mode="light|dark" on <body> (a site's own light/dark switch), else the system setting
function themeFor() {
  const r = document.documentElement.dataset.theme, b = document.body && document.body.dataset.mode;
  for (const v of [r, b]) if (v === 'light' || v === 'dark') return v === 'light' ? 'light' : 'neon';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'neon' : 'light';
}
// the display name of an employer or company on the map (labels only; the data keeps the full name): a trailing "(via ...)"
// and a legal form at the end (GmbH, Ltd., S.A.S. ...) are dropped, repeatedly
const LEGAL_END = /[\s,]+(gmbh\s*&\s*co\.?\s*kg|gmbh|mbh|ag|se|kg|pte\.?\s*ltd\.?|ltd\.?|limited|inc\.?|llc|s\.a\.s\.|s\.a\.|sas|sa|b\.v\.|bv|kft\.?|s\.r\.l\.|srl|oy|ab|plc)[\s,.]*$/i;
const shortName = (name) => { const full = cleanCo(name || ''); let s = full.replace(/\s*\(via [^)]*\)\s*$/i, '').replace(/\s*\((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+[^)]*\)\s*$/i, '').replace(/[\s,.]+$/, '');   // a source suffix, "(via X)" or "(jobs.example.com)", is not part of the name
  for (let q = 0; q < 8; q++) { const t = s.replace(LEGAL_END, '').replace(/[\s,.]+$/, ''); if (!t || t === s) break; s = t; }
  return s || full; };
// a label is a list of lines: [{t, fs, face, alpha, color}] (fs in logical px; p is the text scale). Its box: the widest line,
// the lines at 1.15 x their size, and the padding. align 'center': the block centred on (x, y); 'left' / 'right': the block beside
// the anchor (right of it, or left of it), its first line centred on y (so a dot at the anchor marks the first line).
const MEASURE = new Map();   // text widths at 100 px by face and text (a width is linear in the size): a name is laid out many times per frame, and the label size changes with every zoom step, which made each step measure all its names again
const LLMEMO = new WeakMap();   // the size of a label (its lines are fixed): a candidate position only moves the box
function labelSize(ctx, lines, p) {
  let m = LLMEMO.get(lines);
  if (!m || m.p !== p) {
    let wmax = 0, hsum = 0;
    const L = lines.map((ln) => { const mk = ln.face + '|' + ln.t; let w = MEASURE.get(mk); if (w === undefined) { ctx.font = `${ln.face} 100px system-ui, sans-serif`; w = ctx.measureText(ln.t).width; if (MEASURE.size > 20000) MEASURE.clear(); MEASURE.set(mk, w); } w *= ln.fs * p / 100; const lh = 1.15 * ln.fs * p; wmax = Math.max(wmax, w); hsum += lh; return { ...ln, F: ln.fs * p, lh }; });
    m = { p, L, wmax, hsum }; LLMEMO.set(lines, m);
  }
  return m;
}
// the box of a label alone (no line list): what a candidate position is tested with; labelLayout builds the lines of the one that wins
function labelBox(ctx, lines, x, y, align, p = 1) {
  const { L, wmax, hsum } = labelSize(ctx, lines, p), padX = (align === 'center' ? 5 : 2) * p, padY = 3 * p, W = wmax + 2 * padX, H = hsum + 2 * padY;
  const x0 = align === 'left' ? x : align === 'right' ? x - W : x - W / 2;
  const top = align === 'center' ? y - H / 2 : y - L[0].lh / 2 - padY;
  return [x0, top, x0 + W, top + H];
}
function labelLayout(ctx, lines, x, y, align, p = 1) {
  const { L, wmax, hsum } = labelSize(ctx, lines, p);
  const padX = (align === 'center' ? 5 : 2) * p, padY = 3 * p, W = wmax + 2 * padX, H = hsum + 2 * padY;
  const x0 = align === 'left' ? x : align === 'right' ? x - W : x - W / 2;
  const top = align === 'center' ? y - H / 2 : y - L[0].lh / 2 - padY;
  return { box: [x0, top, x0 + W, top + H], get lines() { let cy = top + padY; return L.map((ln) => { const c = { ...ln, cy: cy + ln.lh / 2, cx: align === 'left' ? x0 + padX : align === 'right' ? x0 + W - padX : x0 + W / 2 }; cy += ln.lh; return c; }); }, align, p };
}
function labelDraw(ctx, lay, halo) {
  ctx.textBaseline = 'middle'; ctx.textAlign = lay.align; ctx.globalCompositeOperation = 'source-over'; ctx.lineJoin = 'round';
  for (const ln of lay.lines) { ctx.font = `${ln.face} ${ln.F}px system-ui, sans-serif`; ctx.globalAlpha = (ln.alpha ?? 1) * labA; ctx.lineWidth = 4 * lay.p; ctx.strokeStyle = halo; ctx.fillStyle = ln.color;
    ctx.strokeText(ln.t, ln.cx, ln.cy); ctx.fillText(ln.t, ln.cx, ln.cy); }
}
// text wrapped at word boundaries to lines of about `width` characters; at most maxLines: a text that needs more is cut on its
// last line with "…"
function wrapText(s, width, maxLines) {
  const words = String(s || '').split(/\s+/).filter(Boolean), lines = []; let cur = '';
  for (const w of words) { if (cur && (cur + ' ' + w).length > width) { lines.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w; }
  if (cur) lines.push(cur);
  // no orphan: a short last word ("I/II", "Lead") stays on the line before when that line overruns the width only a little
  if (lines.length > 1 && lines[lines.length - 1].length <= 5 && (lines[lines.length - 2] + ' ' + lines[lines.length - 1]).length <= width + 6) lines.splice(-2, 2, lines[lines.length - 2] + ' ' + lines[lines.length - 1]);
  if (lines.length > maxLines) { const rest = lines.slice(maxLines - 1).join(' '); lines.length = maxLines - 1; lines.push(cutWords(rest, width)); }
  // a connecting "&" or "+" at a line end moves to the start of the next line ("Test" / "& Verification"); a dangling dash,
  // comma or colon is dropped
  for (let i = 0; i < lines.length - 1; i++) {
    const m = lines[i].match(/\s+([&+])$/); if (m) { lines[i] = lines[i].slice(0, -m[0].length); lines[i + 1] = m[1] + ' ' + lines[i + 1]; }
    lines[i] = lines[i].replace(/[\s,\-–:;\/]+$/, '');
  }
  return lines;
}
// the representative roles of each neighbourhood (the layout's representatives, i.e. the shown roles), the most typical first:
// nearest to the neighbourhood's centre in the embedding. Returns lists[h] = entity indices.
const RR = new WeakMap();   // roleRounds by layer: the result depends on the filter, the link weights and the ages, not on the view, so a zoom frame reuses it
function roleRounds(Ly, lw) {
  let sg = 0; for (let k = 0; k < Ly.ents.length; k++) { const e = Ly.ents[k]; if (!vis[k] || e.hidden || pos[e.idx[0]] < 0) continue; sg = (Math.imul(sg, 31) + k + 7 * Math.round(100 * wOf(e.idx[0])) + (lw ? 13 * Math.round(100 * lw[k]) : 0)) | 0; }
  const hit = RR.get(Ly); if (hit && hit.sg === sg && hit.lw === lw && hit.D === D && hit.vr === vecReady) return hit.out;
  const out = roleRoundsBuild(Ly, lw); RR.set(Ly, { sg, lw, D, vr: vecReady, out }); return out;
}
function roleRoundsBuild(Ly, lw) {
  const byH = Ly.hoods.map(() => []);
  Ly.ents.forEach((e, k) => { if (!vis[k] || e.hidden || pos[e.idx[0]] < 0) return; byH[e.c2].push(k); });
  return byH.map((ks) => { if (!ks.length) return []; const c = new Float32Array(D);
    ks.forEach((k) => { const v = vecOf(Ly.ents[k].idx[0]); for (let d = 0; d < D; d++) c[d] += v[d]; });
    return ks.map((k) => { const v = vecOf(Ly.ents[k].idx[0]); let s = 0; for (let d = 0; d < D; d++) s += v[d] * c[d]; return [s, k]; }).sort((a, b) => (lw ? lw[b[1]] - lw[a[1]] : 0) || (wOf(Ly.ents[b[1]].idx[0]) - wOf(Ly.ents[a[1]].idx[0])) || (b[0] - a[0])).map((x) => x[1]); });
}
// a role title for a label: gender tags and reference codes out, spaces collapsed, cut at 40 characters on a word boundary
const GENDER_TAG = /(?:[(\[]\s*)?\/?\s*[mwfdxh]\s*\/\s*[mwfdxh](?:\s*\/\s*[mwfdxh])*\s*[)\]]?|[(\[]\s*(?:all\s+genders|gn|\*)\s*[)\]]/gi;
const GENDER_END = /(?:^|[\s,\-–])[mwfdxh]\s*\/\s*[mwfdxh](?:\s*\/\s*[mwfdxh])?\s*$/i;
const REF_CODE = /\(\s*[a-z]{0,3}\d{3,}\s*\)|[\s,\-–]*\b(?:m\s?w\s?d|w\s?m\s?d|f\s?m\s?d|h\s?f|f\s?h|d\s?f\s?m)?\s*\b\d{4,}\s*$/gi;
// the company inside a role label's brackets: its short name without a bracket of its own ("STARK (STARK Defence)" -> "STARK")
const coInLabel = (name) => { const s = shortName(name), t = s.replace(/\s*\([^()]*\)\s*$/, '').trim(); return t || s; };
function cleanTitle(title) {
  let s = String(title || '').replace(GENDER_TAG, ' ').replace(/\s+/g, ' ').trim();
  for (let q = 0; q < 4; q++) { const u = s.replace(GENDER_END, '').replace(REF_CODE, '').replace(/\s+/g, ' ').trim(); if (u === s) break; s = u; }
  return s.replace(/[\s,\-–:;\/]+$/, '').trim();
}
function cutWords(s, n) {
  s = String(s || '').trim(); if (s.length <= n) return s;
  let c = s.slice(0, n); const p = c.lastIndexOf(' '); if (p >= n / 2) c = c.slice(0, p);
  return c.replace(/[\s,.\-–:;\/&]+$/, '') + '…';
}
// with the one map: per region and neighbourhood, the visible roles in it (n) and their mean position (xy), so a filter moves a
// label to where its roles are. A label needs at least `min` visible roles: 6, or 0.4 % of the visible roles.
function visStats(Ly) {
  const group = (key, groups) => { const G = groups.map(() => ({ n: 0, sx: 0, sy: 0 })); Ly.ents.forEach((e, k) => { if (!vis[k]) return; const g = G[e[key]]; if (!g) return; g.n++; g.sx += e.x; g.sy += e.y; });
    return G.map((g, q) => ({ r: groups[q], n: g.n, xy: g.n ? [g.sx / g.n, g.sy / g.n] : groups[q].xy })); };
  return { min: Math.max(6, 0.004 * vis.filter(Boolean).length), reg: group('c1', Ly.regions), hood: Ly.past ? [] : group('c2', Ly.hoods) };
}
// ---- drawing. prepare(T) sets the visible points and the taste fit for the current view; paintMap(ctx, P, o) draws the view on
// any context whose transform maps the logical W x H map onto it. o.screen: the lens, sample and zoom buttons are drawn and kept
// clear (o.names 'few'); an exported image has none of them and names the areas and the role labels or company names ('many').
// o.ff: the colour field's grid factor (finer when zoomed or exported big); o.ts: the text scale.
function prepare(T) {
  if (st.mode === 'geo') return prepareGeo(T);
  const Ly = lay(), roles = st.mode === 'roles', showTaste = !!(taste && $('atlas-taste').checked) && !Ly.past;
  if (roles) {
    act = Ly.past ? Ly.ents.map(() => true) : Ly.ents.map((e) => visibleRoles(e).length > 0);
    vis = act;
  } else {
    act = Ly.ents.map((e) => visibleRoles(e).length > 0);
    vis = Ly.ents.map((e) => coFieldsOk(e) && coScopeOk(e));
  }
  fit = showTaste ? fitOf(Ly) : null;
  // a company's open roles in the filter (cn), their weight (cw: the sum of the roles' age weights) and whether one is new today (cNew)
  const cn = new Int32Array(Ly.n), cw = new Float32Array(Ly.n), cNew = new Uint8Array(Ly.n); let cwMax = 0;
  if (!roles) Ly.ents.forEach((e, k) => { for (const i of visibleRoles(e)) { cn[k]++; cw[k] += wOf(i); if (AGE[i] < 1) cNew[k] = 1; } cwMax = Math.max(cwMax, cw[k]); });
  coN = cn;
  const stat = !roles || !perScope || Ly.past ? visStats(Ly) : null;   // companies: the regions' means over their visible companies, as the roles' neighbourhoods
  // the visible roles by age: today, this week, this month (the legend under the map)
  const fresh = { t: 0, w: 0, m: 0 }; if (roles) Ly.ents.forEach((e, k) => { if (!vis[k] || e.ember || (e.hidden && !st.all)) return; const a = ageE(e); if (a < 1) fresh.t++; else if (a < 7) fresh.w++; else if (a < 30) fresh.m++; });
  return { Ly, roles, showTaste, T, ink: css('--ink'), paper: css('--panel'), stat, fresh, heat: !!(roles && TL && $('atlas-heat').checked), cn, cw, cNew, cwMax, lw: linkWeights(Ly) };
}
// the label scale on screen: up to 1.5 x with the map's width, up to 1.35 x with the zoom, so the text grows with the map
const fsk = () => Math.max(1, Math.min(1.5, BW / 900)) * Math.min(1.35, st.z.s ** 0.15);
// a new role's star, or a company's star (strength w: a role's age weight, a company's log weight against the heaviest). R: the radius,
// spark: a sparkle. Neon: the region colour with a glow and a white core. Light: a dark core in the region colour, a soft shadow in the
// region colour and an ink ring. a: the alpha (the points fade in and out with a change of view)
function star(ctx, X0, Y0, R, w, c1, spark, T, ink, a, tier = 3) {   // tier (roles by age): 3 today, 2 this week, 1 this month; the companies' stars are always 3
  const rgb = regionRgb(c1, T.pointL, T.C), c = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`, hc = T.glow ? rgb : regionRgb(c1, 0.45, T.C);
  ctx.globalAlpha = a;
  // the glow: a soft radial halo in the region colour (a gradient is far cheaper than a canvas shadow on every star)
  if (tier > 1) {   // the month's roles have no halo
    const gr = R * (1 + 1.1 * w), gd = ctx.createRadialGradient(X0, Y0, 0, X0, Y0, gr), hs = `${hc[0]},${hc[1]},${hc[2]}`;
    gd.addColorStop(0, `rgba(${hs},${(T.glow ? 0.5 : 0.4) * (tier === 2 ? 0.55 : 1)})`); gd.addColorStop(1, `rgba(${hs},0)`);
    ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(X0, Y0, gr, 0, 7); ctx.fill();
  }
  ctx.beginPath(); ctx.arc(X0, Y0, R, 0, 7);
  if (T.glow) { ctx.fillStyle = c; ctx.fill(); if (tier > 2) { ctx.beginPath(); ctx.arc(X0, Y0, 0.4 * R, 0, 7); ctx.fillStyle = '#ffffff'; ctx.fill(); } }   // neon: the region colour with a white core
  else { const core = regionRgb(c1, 0.48, T.C); ctx.fillStyle = `rgb(${core[0]},${core[1]},${core[2]})`; ctx.fill(); ctx.strokeStyle = spark ? ink : '#ffffff'; ctx.lineWidth = spark ? 1.2 : 1; ctx.stroke(); }   // light: a deep region-colour core with a white ring (an ink ring for today's)
  if (spark) { const s = 1.25 * R; ctx.globalAlpha = 0.65 * a; ctx.strokeStyle = T.glow ? '#ffffff' : ink; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(X0 - s, Y0); ctx.lineTo(X0 + s, Y0); ctx.moveTo(X0, Y0 - s); ctx.lineTo(X0, Y0 + s); ctx.stroke(); }
  ctx.globalAlpha = a;
}
// the company label: its name and, when it has open roles in the filter, their number: "Name (4)"
const coLabel = (nm, n) => (n ? `${nm} (${n})` : nm);
// the deck's glow and territories on a role or company map: one density field per category (role family, or company domain), the hue of the weighted mix, tone-mapped
// brightness, and for the six largest categories a KDE territory tint; cached while the view and the selection do not change
const fxCache = { key: '', img: null }, fxGeo = { key: '', img: null }; const scopedNarrow = () => (cfg.scopes[st.scope] || {}).id !== 'worldwide';
const placeLabelsMemo = { n: -1 }; let focusFam = -1;
function fxCats(Ly, roles) {
  if (roles || (COLORBY.v === 'family' && Ly.regions && Ly.regions.some((r) => r && r.label && FAMKEY[r.label[0]]))) return Ly.regions.map((r) => { const hx = r && r.label ? TK.region[FAMKEY[r.label[0]]] : null; return hx || '#8E9BC0'; });
  return [...Object.keys(TK.domain), 'none'].map((k) => TK.domain[k] || TK.color.context_dot);
}
function inOwnArea(Ly, e) {
  if (e._io === undefined || e._ioL !== Ly.kind) { let v = 1; const RL = reglOf(Ly), RG = regOf(Ly); if (RL && RG) { const fi = RL.at(e.x, e.y), k = e.mf || (Ly.regions[e.c1] && Ly.regions[e.c1].label ? FAMKEY[Ly.regions[e.c1].label[0]] : null); if (fi >= 0 && k) v = RG.families[fi].key === k ? 1 : 0; } e._io = v; e._ioL = Ly.kind; }
  return e._io;
}
// the shared regions, drawn without recomputing on a pan or zoom: the fill is rendered once per selection in map space (1024 x 728 for the unit map) and drawn under the
// current view; the seams are strokes of the areas' outlines, redrawn each frame (a few thousand vertices)
const regCache = { key: '', img: null };
function regionsLive(ctx, P, vis, cn) {
  const { Ly, roles } = P, MW = 1024, MH = 728;
  const key = [Ly.kind, REGC ? 'c' : 'r', COLORBY.v, Ly.n, st.scope, [...st.fields].join(), vis.reduce((t, v) => t + (v ? 1 : 0), 0)].join('|');
  if (regCache.key !== key) {
    const fkeys = {}, color = {}, dim = {}, nco = {}, bins = new Map(), t0 = performance.now(); let tot = 0;
    (Ly.regions || []).forEach((r, d) => { const k = r && r.label ? FAMKEY[r.label[0]] : null; if (k) { fkeys[d] = k; color[k] = TK.region[k]; } });
    Ly.ents.forEach((e, k) => { if (!vis[k] || (e.hidden && !st.all)) return; if (!roles && (weakPos(e) || (scopedNarrow() && !(cn[k] > 0)))) return;
      const fk = e.mf || fkeys[e.c1]; if (!roles && fk) { nco[fk] = (nco[fk] || 0) + 1; tot++; }
      const w = roles ? 1 : Math.min(18, 1 + 2 * Math.sqrt(cn[k] || 0)), cx = Math.round(e.x * MW / 3), cy = Math.round(e.y * MH / 3), bk = cx + ':' + cy; let b = bins.get(bk); if (!b) bins.set(bk, b = { x: cx * 3, y: cy * 3, a: 0 }); b.a += Math.pow(w, 0.6); });
    if (!roles) Object.keys(color).forEach((k) => { dim[k] = 0.35 + 0.65 * Math.min(1, Math.sqrt((nco[k] || 0) / Math.max(1, 0.04 * tot))); });
    const pts = []; bins.forEach((b) => pts.push({ x: b.x, y: b.y, w: Math.pow(b.a, 1 / 0.6) }));
    regCache.img = FX.regionsImage(regOf(Ly), { W: MW, H: MH, res: 1, tx: (x) => x * MW, ty: (y) => y * MH, color, dim, pts, alpha: W < 600 ? 1 : 0.85, floor: W < 600 ? 0.55 : 0.30, noSeam: true }); regCache.key = key;
    if (location.search.indexOf('fxlog') >= 0) console.log('regions ' + pts.length + ' splats ' + Math.round(performance.now() - t0) + ' ms');
  }
  ctx.save(); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.globalAlpha = 1; ctx.drawImage(regCache.img, sx(0), sy(0), BW * st.z.s, BH * st.z.s);
  // soft seams: a dark valley of about 8 px in screen pixels at every zoom (three widening, faint strokes of the area rings, no hard core); the map's outer outline keeps a crisp thin edge
  ctx.lineJoin = 'round'; ctx.lineCap = 'round'; const seam = new Path2D(), RG = regOf(Ly);
  for (const f of RG.families) for (const ring of f.rings) { ring.forEach(([x, y], i) => { if (i) seam.lineTo(sx(x), sy(y)); else seam.moveTo(sx(x), sy(y)); }); seam.closePath(); }
  const sk = Ly.kind === 'companies' ? 1.7 : 1;   // the company atlas: its dots are dense, so its seams carry a little more
  for (const [w, a] of [[11, 0.10], [7, 0.12], [3.5, 0.14]]) { ctx.strokeStyle = `rgba(5,6,12,${Math.min(0.4, a * sk)})`; ctx.lineWidth = w; ctx.stroke(seam); }
  if (RG.outline && RG.outline.length) { const o = new Path2D(); for (const ring of RG.outline) { if (!ring || ring.length < 3 || typeof ring[0][0] !== 'number') continue; ring.forEach(([x, y], i) => { if (i) o.lineTo(sx(x), sy(y)); else o.moveTo(sx(x), sy(y)); }); o.closePath(); } ctx.strokeStyle = 'rgba(5,6,12,0.7)'; ctx.lineWidth = 1.6; ctx.stroke(o); }
  ctx.restore();
}
function fxGlow(ctx, P, vis, cn) {
  const { Ly, roles } = P, cats = fxCats(Ly, roles), dkeys = Object.keys(TK.domain), famMode = roles || (COLORBY.v === 'family' && cats.length === (Ly.regions || []).length);
  if (regOf(Ly) && FX.regionsImage && famMode && (roles || COLORBY.v === 'family')) return regionsLive(ctx, P, vis, cn);   // the company map takes the role families' colours too: territory = label = dot
  const key = [Ly.kind, COLORBY.v, focusFam, Ly.n, st.z.s.toFixed(3), st.z.cx.toFixed(4), st.z.cy.toFixed(4), W, H, st.scope, [...st.fields].join(), vis.reduce((t, v) => t + (v ? 1 : 0), 0)].join('|');
  if (fxCache.key !== key) {
    const pts = [], bins = new Map(), count = new Float64Array(cats.length), t0 = performance.now();
    Ly.ents.forEach((e, k) => { if (!vis[k] || (e.hidden && !st.all)) return; const x = sx(e.x), y = sy(e.y); if (x < -60 || y < -60 || x > W + 60 || y > H + 60) return;
      if (!roles && (weakPos(e) || (scopedNarrow() && !(cn[k] > 0)))) return;   // a position from evidence or fallback text, or a company with no role in the focused place, adds no glow and no territory
      const d = famMode ? e.c1 : (() => { const dm = domOf(e), q = dm ? dkeys.indexOf(dm) : -1; return q; })(); if (d == null || d < 0 || d >= cats.length) return;   // companies without a domain (watch list, no roles) add no glow and no territory
      // a company's weight grows with sqrt(open roles) and is capped, so no single employer (3,000 roles) paints a region
      const w = (roles ? 1 : Math.min(18, 1 + 2 * Math.sqrt(cn[k] || 0))) * (!roles && srcOf(e) === 'lists' ? 0.5 : 1); count[d] += w;   // a domain from programme lists counts at half weight
      // points of one category in the same field cell are one splat (their weights^0.6 summed, as the field adds them): the same field, a fraction of the work
      const cx = Math.round(x * TK.field.grid), cy = Math.round(y * TK.field.grid), bk = d + ':' + cx + ':' + cy; let bp = bins.get(bk);
      if (!bp) { bp = { x: cx / TK.field.grid, y: cy / TK.field.grid, d, a: 0, e: 0 }; bins.set(bk, bp); } bp.a += Math.pow(w, TK.field.weight_exp); bp.e += roles ? 0 : 1; });
    bins.forEach((bp) => pts.push({ x: bp.x, y: bp.y, d: bp.d, w: Math.pow(bp.a, 1 / TK.field.weight_exp), e: bp.e }));
    {
    const six = [...count.keys()].sort((a, b) => count[b] - count[a]).slice(0, 6).filter((d) => count[d] > 0);   // the labelled families keep full brightness, the others run at region.dim
    // territories as the deck: every role family (company map: the deck's three domains), a wide KDE field (sigma x territory.sigma_scale, no size clamp), the same scale (canvas width / 1180)
    const only = [...count.keys()].filter((d) => count[d] > 0);   // a territory per category with companies or roles in view
    const dim = TK.region.dim || 0.7, cols = cats.map((c, d) => { if (!famMode || six.includes(d)) return c; const [r, g, b] = hexRgb(c); return '#' + [r, g, b].map((v) => Math.round(v * dim).toString(16).padStart(2, '0')).join(''); });
    const F = !roles ? { ...TK.field, glow_alpha: TK.field.glow_alpha * 0.6 } : TK.field, TT = !roles && TK.territory_company ? { ...TK.territory, ...TK.territory_company } : TK.territory, sc = W / 1180, fd = FX.field(W, H, pts, cols, F, sc), fdT = FX.field(W, H, pts, cols, { ...F, sigma_px: F.sigma_px * TT.sigma_scale, sigma_max: 99, sigma_min: 0 }, sc);
    const res = FX.paint(fd, cols, F, { ...TT, only }, fdT), sm = document.createElement('canvas'); sm.width = res.w; sm.height = res.h;
    sm.getContext('2d').putImageData(new ImageData(res.rgba, res.w, res.h), 0, 0); fxCache.key = key; fxCache.img = sm; if (location.search.indexOf('fxlog') >= 0) console.log('fx ' + pts.length + ' splats ' + Math.round(performance.now() - t0) + ' ms');
    }
  }
  ctx.save(); ctx.globalAlpha = 1; ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(fxCache.img, 0, 0, W, H); ctx.restore();
}
function paintMap(ctx, P, o) {
  NEON.n = 0;
  const { Ly, roles, T, ink, paper, stat, cn, cw, lw } = P, screen = o.screen, many = o.names === 'many', relZ0 = st.z.s / (st.fitS || 1), zoomed = relZ0 >= 1.8, ff = o.ff || 1, ks = Math.max(1, W * H / (900 * 640));   // ks: the label caps grow with the area
  const light = !!o.noLabels;   // a frame kept for a change of view: the field and the points, no labels
  const ts = screen ? fsk() : (o.ts || 1), zf = Math.min(2.5, Math.sqrt(st.z.s)), dot = (VIEWM.mode === 'dots' ? 2.2 : 2) * zf;
  const bg = T.bg || paper, halo = T.halo || paper, tintOf = (c) => { const r = regionRgb(c, T.tintL, T.C); return `rgb(${r[0]},${r[1]},${r[2]})`; };
  ctx.globalCompositeOperation = 'source-over';
  if (screen && !T.bg && !T.multiply) ctx.clearRect(0, 0, W, H); else { ctx.globalAlpha = 1; ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H); }
  // links between neighbourhoods (roles) or between regions (companies): the share of neighbour links that cross
  if (Ly.links.length) { const mx = Math.max(...Ly.links.map((l) => l[2])); ctx.strokeStyle = T.linkInk || ink; ctx.lineWidth = 1; const HX = stat ? stat.hood : Ly.hoods;
    for (const [a, b, w] of Ly.links) { if (stat && (!HX[a].n || !HX[b].n)) continue; const pa = HX[a].xy, pb = HX[b].xy; ctx.globalAlpha = T.linkInk ? 0.04 + 0.12 * (w / mx) : 0.05 + 0.25 * (w / mx); ctx.beginPath(); ctx.moveTo(sx(pa[0]), sy(pa[1])); ctx.lineTo(sx(pb[0]), sy(pb[1])); ctx.stroke(); } }
  // a soft colour field behind the points: each region's colour, blended where regions meet, stronger where points are dense
  const fo = { strength: T.fieldStrength, L: T.fieldL, C: T.C, ff, op: T.multiply ? 'multiply' : 'source-over' };
  // with a link: the whole map's field at 20 %, then the linked points' field where they are over-represented (o.wt), so the colour shows
  // where the selection concentrates, not just where it is (a large selection spreads over most of the map)
  const fl = lw ? { ...fo, strength: fo.strength * 0.2 } : fo;
  const DOTS = VIEWM.mode === 'dots';   // dots: no colour field; the points carry the map
  if (DOTS) {   // the crowding of a spot, as the colour field would have counted it (raw points per screen cell against the typical occupied cell): a dense cluster gets fainter points, not a solid blob
    const GW = Math.round(96 * ff * W / BW), GH = Math.round(68 * ff * H / BH), raw = new Float32Array(GW * GH);
    Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x) / W, Y0 = sy(e.y) / H; if (X0 < 0 || X0 >= 1 || Y0 < 0 || Y0 >= 1) return; raw[Math.floor(Y0 * GH) * GW + Math.floor(X0 * GW)]++; });
    const nz = [...raw].filter((x) => x > 0).sort((a, b) => a - b), typical = nz.length ? nz[Math.floor(nz.length / 2)] : 1;
    densAt = (px, py) => Math.max(1, raw[Math.min(GH - 1, Math.max(0, Math.floor(py / H * GH))) * GW + Math.min(GW - 1, Math.max(0, Math.floor(px / W * GW)))] / typical); }
  else if (FX && (!lw || regOf(Ly)) && (roles || Ly.kind === 'companies')) fxGlow(ctx, P, vis, cn);   // with the shared regions the areas stay under a focus too (no colour blobs)   // the deck's glow and territories
  else { if (T.glow) { colourField(ctx, Ly, fl); colourField(ctx, Ly, { ...fl, strength: T.glow.strength, extra: T.glow.extra, additive: true }); }
  else colourField(ctx, Ly, fl);
  if (lw) colourField(ctx, Ly, { ...fo, wt: (k) => lw[k] }); }
  // hot and cold spots: after the colour field, before the points; an area keeps its colour and only gets brighter or dimmer
  if (P.heat) heatField(ctx, ff, T, bg);
  let shown = 0; const hot = [], buckets = new Map(), weakQ = [], strongQ = [], famBright = [];
  // a company's dot: by its open roles (1.6 + 1.1 sqrt(n), at most 5.5), 1.3 for a company with none
  const relZ = relZ0, zt = ez(Math.log2(Math.max(1, relZ)) / Math.log2(6)), d0 = W < 600 ? 1.3 : 1.6, dd = d0 + (4.1 - d0) * Math.pow(zt, 1.1), starK = ez((relZ - 1.8) / 2.5), bright = 0.5;   // the far-out look at every zoom: dots stay fine texture (about 1 px to a 5 px disc at 6 x), a light tint of their area's colour, translucent; the areas keep full strength   // dots: about 1 px at the fit zoom, full size at about 6 x; strength, off-area dimming, stars and markers follow the same curve   // the role dots at the whole-map view: fine texture of about 1 px, growing with the zoom; one outside its own area is dim until zoomed
  neonDot.calm = !roles && !!regOf(Ly); neonDot.zt = zt;
  const rcOf = (k) => (cn[k] ? Math.min(5.5, 1.6 + 1.1 * Math.sqrt(cn[k])) : 1.9) * zf;
  // a star's strength: a role's age weight; a company's log weight against the heaviest company
  const starOf = (k) => (roles ? wE(Ly.ents[k]) : 0);   // companies: plain dots by their open roles, no stars (a star per hiring company made the map a glare)
  // companies with no open role in the filter: small faint dots, drawn first, no rings
  if (!roles) Ly.ents.forEach((e, k) => { if (cn[k] || !vis[k] || (lw && lw[k] > 0)) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < -5 || Y0 < -5 || X0 > W + 5 || Y0 > H + 5) return;
    const rgb = regionRgb(e, T.dimL, T.C); ctx.globalAlpha = T.dimA ?? 0.28; ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`; ctx.beginPath(); ctx.arc(X0, Y0, rcOf(k), 0, 7); ctx.fill(); });
  // the linked points (see linkBuild): a soft halo in the region colour, larger and stronger with the weight
  if (lw && !regOf(Ly)) Ly.ents.forEach((e, k) => { if (!(lw[k] > 0) || !vis[k] || (e.hidden && !st.all)) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < -5 || Y0 < -5 || X0 > W + 5 || Y0 > H + 5) return;
    const rgb = regionRgb(e, T.pointL, T.C), R = (roles ? dot : rcOf(k)) * (3 + 6 * lw[k]), gd = ctx.createRadialGradient(X0, Y0, 0, X0, Y0, R), hs = `${rgb[0]},${rgb[1]},${rgb[2]}`;
    gd.addColorStop(0, `rgba(${hs},${0.55 * lw[k]})`); gd.addColorStop(1, `rgba(${hs},0)`); ctx.globalAlpha = 1; ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(X0, Y0, R, 0, 7); ctx.fill(); });
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; if ((act[k] || !roles) && !e.ember) shown++; /* every company is drawn, those without open roles small and dim */ if (e.hidden && !st.all) return;
    const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < -5 || Y0 < -5 || X0 > W + 5 || Y0 > H + 5) return;
    if (e.ember) { ctx.globalAlpha = e.ea; ctx.fillStyle = 'rgb(190,120,60)'; ctx.fillRect(X0 - dot / 2, Y0 - dot / 2, dot, dot); return; }   // a role last seen before the scrubbed time: a dim warm ember
    const sv = starOf(k), lk = lw ? lw[k] : -1;   // lk: the link's weight (-1: no link; 0: dimmed)
    if (sv > 0 && !(REG && roles)) { hot.push([k, sv, lk]); return; }
    if (sv >= 0.4 && starK > 0.04) { hot.push([k, sv, lk]); return; }   // only this week's roles carry the new-role marker; older new ones stay ordinary dots   // new roles, and companies with some: drawn after the others, on top (roles: today, this week, this month, in falling intensity)   // new roles, and companies with some: drawn after the others, on top
    if (roles && REG && FX.regionsImage) {   // fine texture on the areas: the family colour lightly brightened, a dot outside its own area dim (full again when zoomed in or its family is in focus)
      let fr = famBright[e.c1]; if (fr === undefined) { const fk = Ly.regions[e.c1] && Ly.regions[e.c1].label ? FAMKEY[Ly.regions[e.c1].label[0]] : null; fr = famBright[e.c1] = fk && TK.region[fk] ? hexRgb(TK.region[fk]).map((v) => Math.round(v * (1 - bright) + 255 * bright)) : null; }
      if (fr) { const own = inOwnArea(Ly, e) || (focusFam >= 0 && e.c1 === focusFam), lkv = lw ? lw[k] : -1; let al = (act[k] ? 0.82 : 0.66) * (own ? 1 : 0.6 + 0.25 * zt) * (focusFam >= 0 && e.c1 !== focusFam ? 0.45 : 1); if (lkv > 0) al = 1; else if (lkv === 0) al *= 0.35;   // a focus (links shown): the linked dots at full strength and larger, the rest dimmed, the areas stay
        const q = Math.round(al * 20), key = (e.c1 << 6) + q, ds = lkv > 0 ? Math.max(3, dd * 2) : dd;
        let b = buckets.get(key); if (!b) buckets.set(key, b = { q, rgb: fr, p: new Path2D() }); if (ds > 2.4) b.p.moveTo(X0 + ds / 2, Y0), b.p.arc(X0, Y0, ds / 2, 0, 7); else b.p.rect(X0 - ds / 2, Y0 - ds / 2, ds, ds); return; } }
    // crowded spots get fainter points so a dense cluster does not glare; sparse ones keep full strength
    const a = lk > 0 ? T.pointA : lk === 0 ? 0.25 * (act[k] ? T.pointA : 0.45) : (act[k] ? T.pointA : roles ? 0.45 : 0.8) * Math.max(0.35, Math.min(1, 1 / Math.pow(densAt(X0, Y0), 0.6))) * (fit ? 0.12 + 0.88 * fit[k] : 1) * (P.heat ? 0.45 : 1);
    if (a <= 0.003) return;
    let rgb = regionRgb(e, act[k] || lk > 0 ? T.pointL : T.dimL, T.C); const fxr = FX && roles && Ly.regions[e.c1] && Ly.regions[e.c1].label ? TK.region[FAMKEY[Ly.regions[e.c1].label[0]]] : null; if (fxr) rgb = hexRgb(fxr);
    if (roles) {   // the role points go into one path per colour and alpha (a fill each, not one per point)
      const q = Math.round(a * 20), key = `${fxr ? 'f' + e.c1 : Math.round(hueOf(e))}|${act[k] ? 1 : 0}|${q}`; let b = buckets.get(key);
      if (!b) buckets.set(key, b = { q, rgb, p: new Path2D() }); b.p.rect(X0 - dot / 2, Y0 - dot / 2, dot, dot); return; }
    // a company with open roles: a dot by its number of roles; on neon a thin ring in its colour, on light none
    if (TK && !T.multiply) { const dm = domOf(e), ls = dm && srcOf(e) === 'lists', weak = (weakPos(e) || scopedNarrow()) && !(cn[k] > 0);   // positions from evidence or fallback text, with no open role: lighter, smaller, drawn first (underneath)
      const fam = COLORBY.v === 'family' ? (e.mf && TK.region[e.mf]) || (Ly.regions[e.c1] && Ly.regions[e.c1].label ? TK.region[FAMKEY[Ly.regions[e.c1].label[0]]] : '') : '', col = REG && fam ? lighten(fam, 0.15) : fam || (dm ? TK.domain[dm] : NODOM()), ctxK = (focusFam >= 0 && e.c1 !== focusFam ? 0.3 : 1);   // the dot takes its territory's colour (label = area = dot); a hovered territory leaves the rest as context
      if (weak) weakQ.push([X0, Y0, col, dm || 'none', ctxK]); else if (!dm && !fam) neonDot(ctx, X0, Y0, 0, NODOM(), 'none', 0.5 * ctxK, false, 0.8); else strongQ.push([X0, Y0, cn[k], col, dm || 'none', Math.min(1, a) * (ls ? 0.5 : 1) * ctxK, ls]); return; }   // the field under the circles is the glow: no extra halo here, so dense centres do not sum to white
    ctx.globalAlpha = a; ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    ctx.beginPath(); ctx.arc(X0, Y0, rcOf(k), 0, 7); ctx.fill();
    if (!T.multiply) { ctx.strokeStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.4)`; ctx.lineWidth = 1.2; ctx.stroke(); } });
  neonDot.calm = !roles && !!regOf(Ly); neonDot.zt = zt;
  for (const [X0, Y0, col, dm, ck] of weakQ) neonDot(ctx, X0, Y0, 0, col, dm, 0.35 * (ck || 1), false, 0.5);   // underneath
  neonDot.calm = !roles && !!regOf(Ly); neonDot.zt = zt;
  { const was = NEON.rMax; NEON.rMax = Math.min(was, 7 + 2.5 * zt);   // at the whole-map view the biggest circles stop at 9 px, so they overlap less and the territories read through; they grow back as the map is zoomed
    for (const [X0, Y0, n, col, dm, al, ls] of strongQ) neonDot(ctx, X0, Y0, Math.max(n, 2.5), col, dm, al, false, ls ? 0.6 : 1); NEON.rMax = was; }   // a mid-size employer is at least about 3 px; the biggest 7 px at the fit zoom, growing as the map is zoomed in
  // light theme: the linked points get a ring in a deep shade of their region colour, so they stand out on white
  if (lw && T.multiply) Ly.ents.forEach((e, k) => { if (!(lw[k] > 0) || !vis[k] || (e.hidden && !st.all)) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < -5 || Y0 < -5 || X0 > W + 5 || Y0 > H + 5) return;
    const rgb = regionRgb(e, 0.35, T.C); ctx.globalAlpha = 1; ctx.strokeStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.arc(X0, Y0, (roles ? dot * 1.6 : rcOf(k)) + 1.5, 0, 7); ctx.stroke(); });
  for (const b of buckets.values()) { if (!b.q) continue; ctx.globalAlpha = b.q / 20; ctx.fillStyle = `rgb(${b.rgb[0]},${b.rgb[1]},${b.rgb[2]})`; ctx.fill(b.p); }
  // the new roles and the companies with some, on top
  if (hot.length && roles && REG) { ctx.save(); for (const [k, sv, lk] of hot) { const e = Ly.ents[k], X0 = sx(e.x), Y0 = sy(e.y), fk = Ly.regions[e.c1] && Ly.regions[e.c1].label ? FAMKEY[Ly.regions[e.c1].label[0]] : null, c = fk && TK.region[fk] ? hexRgb(TK.region[fk]) : [200, 210, 230], lt = c.map((v) => Math.round(v * 0.45 + 255 * 0.55)), al = (lk === 0 ? 0.25 : 1) * starK;
      ctx.globalAlpha = 0.85 * al; ctx.strokeStyle = `rgb(${lt[0]},${lt[1]},${lt[2]})`; ctx.lineWidth = 0.9; ctx.beginPath(); ctx.arc(X0, Y0, 2.6, 0, 7); ctx.stroke(); ctx.globalAlpha = al; ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(X0, Y0, 0.9, 0, 7); ctx.fill(); } ctx.restore(); }
  else if (hot.length) for (const [k, sv, lk] of hot) { const e = Ly.ents[k], X0 = sx(e.x), Y0 = sy(e.y), base = roles ? (REG ? dd : dot) : rcOf(k); star(ctx, X0, Y0, base * (1 + (roles ? 0.9 : 0.8) * sv), sv, e, roles ? sv >= 1 : !!P.cNew[k], T, ink, (lk === 0 ? 0.25 : 1) * (roles && REG ? starK : 1), roles ? (sv >= 1 ? 3 : sv >= 0.4 ? 2 : 1) : 3); }
  // the point whose card is open: a ring (on screen only)
  if (screen && sel && sel.ly === Ly && vis[sel.k]) {
    const e = Ly.ents[sel.k], R = (roles ? dot * (1 + 1.6 * wE(e)) : rcOf(sel.k) * (1 + 1.6 * starOf(sel.k))) + 4;
    ctx.globalAlpha = 1; ctx.strokeStyle = T.linkInk || ink; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(sx(e.x), sy(e.y), R, 0, 7); ctx.stroke();
  }
  Ly.ents.forEach((e) => { const v = voteOf(e.id); if (!v) return; const col = v > 0 ? '#2fb36b' : '#d9534f', x = sx(e.x), y = sy(e.y); ctx.globalAlpha = 1; ctx.fillStyle = col; ctx.strokeStyle = halo; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fill(); ctx.stroke(); });
  // keep: the frame so far (the field and the points, no labels) is copied for a change of view: it is that change's frame before
  if (o.keep) { const k = base || (base = { c: document.createElement('canvas') }); k.c.width = ctx.canvas.width; k.c.height = ctx.canvas.height; k.c.getContext('2d').drawImage(ctx.canvas, 0, 0); k.z = { ...st.z }; }
  const counts = { areas: 0, roles: 0, companies: 0, lens: 0, fresh: 0 };
  // labels, largest first. A label is drawn only where its box fits inside the map, clear of the lens and the zoom buttons (on
  // screen) and of every label already placed; otherwise it is left out. Areas first, then role labels or company names.
  if (!light) {
  const boxes = screen ? [[W - 56, 0, W, 180]] : [];
  if (screen && !roles && lw && hook.areaBoxes) for (const q of hook.areaBoxes()) boxes.push([q[0] - 2, q[1] - 2, q[2] + 2, q[3] + 2]);   // a linked company view: the names keep clear of the area names (the site module's, placed first)
  const lr = lensOn() ? st.size * BW + 6 : 0, lcx = sx(st.lens.x), lcy = sy(st.lens.y);
  // pad: an opportunistic label (a representative or a new role's title) needs that much free space around it, twice that around
  // area names, so it only appears where the map has room; area names and lens labels pass 0
  // what a name must keep clear of, besides the other names and the lens: the bright points (new roles, stars, linked points; never covered, except by
  // an area's name, where it counts against the position) and, as a cost, the crowd of points under it. Every candidate is scored (points per grid
  // cell under it, 4 per bright point, a little more for each step down the list) and the best is drawn; o2.self is the point the name belongs to.
  const CELL2 = 24 * ts, gw2 = Math.ceil(W / CELL2) + 1, gh2 = Math.ceil(H / CELL2) + 1, grid2 = new Uint16Array(gw2 * gh2), bright = [];
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < 0 || Y0 < 0 || X0 >= W || Y0 >= H) return; grid2[Math.floor(Y0 / CELL2) * gw2 + Math.floor(X0 / CELL2)]++;
    const w = roles ? wE(e) : starOf(k); if (w > 0) bright.push([X0, Y0, (roles ? dot * (1 + 1.6 * w) : rcOf(k) * (1 + 1.6 * w)) + 2 * ts]); });
  const crowd = (b) => { let c = 0, n = 0; for (let gy = Math.max(0, Math.floor(b[1] / CELL2)); gy <= Math.min(gh2 - 1, Math.floor(b[3] / CELL2)); gy++) for (let gx = Math.max(0, Math.floor(b[0] / CELL2)); gx <= Math.min(gw2 - 1, Math.floor(b[2] / CELL2)); gx++) { c += grid2[gy * gw2 + gx]; n++; } return n ? c / n : 0; };
  let brGrid = null, brMax = 0; const BCELL = 48;
  const hitBright = (b, self, lim = 1e9) => { let n = 0; if (!brGrid) { brGrid = new Map(); for (const q of bright) { brMax = Math.max(brMax, q[2]); const key = Math.floor(q[0] / BCELL) * 100003 + Math.floor(q[1] / BCELL); let a = brGrid.get(key); if (!a) brGrid.set(key, a = []); a.push(q); } }
    const gx0 = Math.floor((b[0] - brMax) / BCELL), gx1 = Math.floor((b[2] + brMax) / BCELL), gy0 = Math.floor((b[1] - brMax) / BCELL), gy1 = Math.floor((b[3] + brMax) / BCELL);
    for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) { const cell = brGrid.get(gx * 100003 + gy); if (!cell) continue; for (const q of cell) { if (self && Math.abs(q[0] - self[0]) < 1 && Math.abs(q[1] - self[1]) < 1) continue; if (!(q[0] + q[2] < b[0] || q[0] - q[2] > b[2] || q[1] + q[2] < b[1] || q[1] - q[2] > b[3])) { n++; if (n >= lim) return n; } } } return n; };
  const place = (lines, cands, free, pad = 0, o2 = {}) => { let best = null;
    cands.forEach(([x, y, a], idx) => { const b = labelBox(ctx, lines, x, y, a, ts);
      if (b[0] < 4 || b[1] < 4 || b[2] > W - 4 || b[3] > H - 4) return;
      if (screen && !free) { const nx = Math.max(b[0], Math.min(lcx, b[2])), ny = Math.max(b[1], Math.min(lcy, b[3])); if (Math.hypot(nx - lcx, ny - lcy) < lr) return; }
      for (let i = 0; i < boxes.length; i++) { const q = boxes[i], m = pad * (q.area ? 2 : 1); if (!(b[2] + m < q[0] || b[0] - m > q[2] || b[3] + m < q[1] || b[1] - m > q[3])) return; }
      const hb = o2.flat ? 0 : hitBright(b, o2.self, o2.soft ? 1e9 : 1); if (hb && !o2.soft) return;
      const sc = o2.flat ? idx : crowd(b) + 4 * hb + (o2.step ?? 0.15) * idx;   /* flat: the first free position of the list, whatever lies under it */ if (!best || sc < best.sc) best = { x, y, a, b, sc }; });
    if (!best) return false; boxes.push(best.b); labelDraw(ctx, labelLayout(ctx, lines, best.x, best.y, best.a, ts), halo); return best.b; };
  const OPP = screen ? 8 * ts : 0;   // the free margin for opportunistic labels on screen (images stay dense)
  const ENT_FS = 9;   // employer and company names: 9 px (about 72 % of the neighbourhood names, never below 9)
  // the regions and neighbourhoods as { r, n, xy }: with the one map, the visible roles and their mean position (see visStats)
  const regs = stat ? stat.reg.filter((g) => g.n >= stat.min) : Ly.regions.map((r) => ({ r, n: r.n, xy: r.xy })), hoods = stat ? stat.hood.filter((g) => g.n >= stat.min) : Ly.hoods.map((r) => ({ r, n: r.n, xy: r.xy }));
  const byN = (list, sub) => list.map((g) => ({ ...g, sub })).sort((a, b) => (b.lens ? 1 : 0) - (a.lens ? 1 : 0) || b.n - a.n);
  // an area can lie in several separate patches, and its mean position then falls between them: each area is named at its dense
  // patches instead (local maxima of its points on a coarse screen grid, up to 3, well apart; the main patch at full size)
  const patches = (list, key, groups) => { if (!stat) return list; const GW = 32, GH = Math.max(8, Math.round(32 * H / W)), byG = new Map();
    Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 < 0 || Y0 < 0 || X0 >= W || Y0 >= H) return; let g = byG.get(e[key]);
      if (!g) { g = { c: new Float32Array(GW * GH), x: new Float32Array(GW * GH), y: new Float32Array(GW * GH) }; byG.set(e[key], g); }
      const q = Math.floor(Y0 / H * GH) * GW + Math.floor(X0 / W * GW); g.c[q]++; g.x[q] += X0; g.y[q] += Y0; });
    const out = []; for (const g0 of list) { const g = byG.get(groups.indexOf(g0.r)); if (!g) { out.push(g0); continue; }
      const S = new Float32Array(GW * GH), at = (x, y) => (x < 0 || y < 0 || x >= GW || y >= GH ? 0 : g.c[y * GW + x]);
      for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let t = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) t += at(x + dx, y + dy); S[y * GW + x] = t; }
      const pk = []; for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { const v = S[y * GW + x]; if (v < Math.max(stat.min, 0.15 * g0.n)) continue; let top = true;
        for (let dy = -1; dy <= 1 && top; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if ((dx || dy) && xx >= 0 && yy >= 0 && xx < GW && yy < GH && S[yy * GW + xx] > v) { top = false; break; } }
        if (top) pk.push([v, x, y]); }
      pk.sort((a, b) => b[0] - a[0]); const kept = []; for (const p of pk) { if (kept.length >= (many || zoomed ? 3 : 1)) break; if (kept.every((o) => Math.hypot(o[1] - p[1], o[2] - p[2]) >= 6)) kept.push(p); }
      if (!kept.length) { out.push(g0); continue; }
      kept.forEach(([v, x, y], i) => { let n = 0, X = 0, Y = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= GW || yy >= GH) continue; const q = yy * GW + xx; n += g.c[q]; X += g.x[q]; Y += g.y[q]; }
        out.push({ ...g0, n: i ? v : g0.n, xy: [ux(X / n), uy(Y / n)] }); }); }
    return out; };
  // areas: regions at full view, neighbourhoods when zoomed in (or, in an image, always, after the regions, in a smaller weight)
  const regP = patches(regs, 'c1', Ly.regions);
  // on screen the area that holds most of the lens's points is named in the lens, first of all (at the mean of those points)
  if (screen && stat && lensOn()) { const lr2 = (st.size * BW) ** 2, lx = sx(st.lens.x), ly = sy(st.lens.y), by = new Map();
    Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x), Y0 = sy(e.y); if ((X0 - lx) ** 2 + (Y0 - ly) ** 2 > lr2) return; const g = by.get(e.c1) || { n: 0, x: 0, y: 0 }; g.n++; g.x += e.x; g.y += e.y; by.set(e.c1, g); });
    const top = [...by].sort((a, b) => b[1].n - a[1].n)[0], R0 = top && Ly.regions[top[0]];
    if (R0 && top[1].n >= 3) regP.unshift({ r: R0, n: Math.max(top[1].n, stat.min), xy: [top[1].x / top[1].n, top[1].y / top[1].n], lens: true }); }
  const areas = many ? [...byN(regP, false), ...(roles ? byN(hoods, true) : [])] : roles && !zoomed && !Ly.past ? [...byN(regP, false), ...byN(hoods, true).slice(0, Math.round(18 * ks))] : byN(roles && zoomed && !Ly.past ? hoods : regP, false);
  // area names first: they win over any single role or company label
  const areaInk = (sub) => (T.areaInk ? (sub ? T.subInk : T.areaInk) : ink);
  const areaNames = new Set();   // a name is drawn once: a neighbourhood called like a region shown already is left out
  for (const { r, n, xy, sub } of (screen && hk.ownLabels && !Ly.past ? [] : areas)) {   // a module draws its own area names (hook setLabels)
    if (sub && areaNames.has(nameOf(r).toLowerCase())) continue;
    if (counts.areas >= Math.round((many ? 400 : 44) * ks) || (!r.words.length && !r.label)) continue;
    const fs = sub ? Math.round(Math.max(9, Math.min(12, 6 + Math.sqrt(n) * 0.22))) : Math.round(Math.max(11, Math.min(18, 7 + Math.sqrt(n) * 0.33)));
    const ri = roles ? -1 : Ly.regions.indexOf(r), col = ri < 0 ? areaInk(sub) : (() => { const q = regionRgb(ri, T.glow ? 0.86 : 0.36, T.C); return `rgb(${q[0]},${q[1]},${q[2]})`; })();   // a company group's name in its own colour, so it is plain which group it names
    const lines = wrapText(nameOf(r), roles ? 18 : 20, 3).map((t) => ({ t, fs, face: sub ? '500' : '600', alpha: 1, color: col }));   // company groups have long names
    const X0 = sx(xy[0]), Y0 = sy(xy[1]), dy = 1.4 * fs * ts * lines.length;   // the patch centre, else just above or below it
    // area names may sit inside the lens (free): placed first, the lens's own labels fit around them
    const ring = []; for (const f of [1, 2]) for (let q = 0; q < 8; q++) ring.push([X0 + Math.cos(q * Math.PI / 4) * f * dy * 1.7, Y0 + Math.sin(q * Math.PI / 4) * f * dy, 'center']);
    // an area is named in the middle of its patch, over its points (just above or below when another name is there; a company group, coloured like it,
    // else on the nearest ring around it, never farther: a name away from its group cannot be told apart)
    const ab = place(lines, [[X0, Y0, 'center'], [X0, Y0 - dy, 'center'], [X0, Y0 + dy, 'center'], ...(roles ? [] : ring.slice(0, 8))], true, 0, { flat: true }); if (ab) { ab.area = true; counts.areas++; areaNames.add(nameOf(r).toLowerCase()); }
  }
  // the roles and companies in the lens are labelled at any zoom (roles: newest first, then nearest the lens centre; companies: most open
  // roles first). On screen the other new roles follow, newest first. They come after the area names and fit around them, and may lie
  // inside the lens. A role title is used once; in the lens the same title at the same company is skipped.
  const rL = st.size * BW, ccx = sx(st.lens.x), ccy = sy(st.lens.y), lensCap = many ? 40 : (!roles && lw ? (W < 600 ? 6 : 9) : Math.round(12 * ks)), newCap = Math.round(8 * ks);
  const d2 = (k) => (sx(Ly.ents[k].x) - ccx) ** 2 + (sy(Ly.ents[k].y) - ccy) ** 2, inMap = (X0, Y0) => X0 >= 0 && Y0 >= 0 && X0 <= W && Y0 <= H;
  const seenT = new Set(), seenC = new Set(), labelled = new Set();
  const byAge = (a, b) => { const x = AGE[Ly.ents[a].idx[0]], y = AGE[Ly.ents[b].idx[0]]; return x !== y ? (x < y ? -1 : 1) : d2(a) - d2(b); };
  const cand = (X0, Y0, lines) => { const b = labelBox(ctx, lines, 0, 0, 'center', ts), hh = (b[3] - b[1]) / 2, out = [];
    for (const g of [6, 14]) { const d = g * ts, e = d * 0.72; out.push([X0 + d, Y0, 'left'], [X0 - d, Y0, 'right'], [X0, Y0 - d - hh, 'center'], [X0, Y0 + d + hh, 'center'],
      [X0 + e, Y0 - e - hh * 0.5, 'left'], [X0 - e, Y0 - e - hh * 0.5, 'right'], [X0 + e, Y0 + e + hh * 0.5, 'left'], [X0 - e, Y0 + e + hh * 0.5, 'right']); }
    return out; };
  // a role's label: its title (up to 2 lines of about 26 characters, "✦ " before the first line when new today), then its company in brackets
  const roleLines = (title, row, col, pre = '') => { const ls = wrapText(title, 26, 2).map((t) => ({ t, fs: ENT_FS, face: 'italic 400', alpha: 0.9, color: col })); ls[0].t = pre + ls[0].t;
    return ls.concat([{ t: `(${cutWords(coInLabel(row[2]), 28)})`, fs: ENT_FS * 0.9, face: 'italic 400', alpha: 0.8, color: col }]); };
  const roleLab = (k, free) => { const e = Ly.ents[k], row = rows[e.idx[0]], title = cleanTitle(row[1]), X0 = sx(e.x), Y0 = sy(e.y), col = T.tintL ? tintOf(e) : ink;
    if (!title) return false; const lines = roleLines(title, row, col, wOf(e.idx[0]) >= 1 ? '✦ ' : '');
    if (!place(lines, cand(X0, Y0, lines), free, free ? 0 : OPP, { self: [X0, Y0] })) return false;
    seenT.add(title.toLowerCase()); labelled.add(k); ctx.globalAlpha = 0.95; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X0, Y0, 2.4 * ts, 0, 7); ctx.fill(); return true; };
  if (roles && !Ly.past) {
    const pool = []; Ly.ents.forEach((e, k) => { if (rL > 0 && vis[k] && !(e.hidden && !st.all) && d2(k) <= rL * rL) pool.push(k); }); pool.sort(byAge);
    for (const k of pool) { if (counts.lens >= lensCap) break; const e = Ly.ents[k], row = rows[e.idx[0]], title = cleanTitle(row[1]), tk = title.toLowerCase() + '|' + row[2];
      if (!title || !inMap(sx(e.x), sy(e.y)) || seenC.has(tk)) continue; if (roleLab(k, true)) { seenC.add(tk); counts.lens++; } }
    if (screen && !hk.ownLabels) { const fresh = []; Ly.ents.forEach((e, k) => { if (vis[k] && !(e.hidden && !st.all) && wOf(e.idx[0]) > 0 && !labelled.has(k) && inMap(sx(e.x), sy(e.y))) fresh.push(k); }); fresh.sort(byAge);
      for (const k of fresh) { if (counts.fresh >= newCap) break; const t = cleanTitle(rows[Ly.ents[k].idx[0]][1]).toLowerCase(); if (!t || seenT.has(t)) continue; if (roleLab(k, false)) counts.fresh++; } }
  } else if (!roles) {
    // the companies in the lens, with their open roles in brackets (a company with none: its name only)
    const pool = []; Ly.ents.forEach((e, k) => { if (rL > 0 && vis[k] && e.name && !(e.hidden && !st.all) && d2(k) <= rL * rL) pool.push(k); });
    pool.sort((a, b) => cn[b] - cn[a] || d2(a) - d2(b));
    for (const k of pool) { if (counts.lens >= lensCap) break; const e = Ly.ents[k], X0 = sx(e.x), Y0 = sy(e.y), nm = shortName(e.name);
      if (!nm || !inMap(X0, Y0) || seenC.has(nm)) continue; const col = T.tintL ? tintOf(e) : ink, lines = wrapText(coLabel(nm, cn[k]), 22, 2).map((t) => ({ t, fs: ENT_FS, face: 'italic 400', alpha: 0.9, color: col }));
      if (place(lines, cand(X0, Y0, lines), true, 0, { self: [X0, Y0] })) { seenC.add(nm); counts.lens++; } }
  }
  // roles (roles map): one representative role per neighbourhood, the most typical first, in rounds across the neighbourhoods
  // (the first of every neighbourhood, then the second of each, ...) so the labels spread over the map; each label is the role's
  // title and its company in brackets, beside a small dot marker at the role's own position. A title is used once.
  if (roles && !Ly.past && (many || (zoomed && relZ0 >= 4 && !(screen && hk.ownLabels && false)))) {   // role titles come one by one from about 4 x the fit zoom
    const cap = Math.round((many ? 120 : 14 * ez((relZ0 - 4) / 3)) * ks), lists = roleRounds(Ly, lw), order = [...Ly.hoods.keys()].sort((x, y) => (stat ? stat.hood[y].n - stat.hood[x].n : Ly.hoods[y].n - Ly.hoods[x].n));
    let tries = 0; const tLab = performance.now();   // attempts at a title (one fit test per candidate position): a crowded map where nothing fits would test every role on screen (9,700 tests, 2.6 s at the first zoom past 4 x), so the work is bounded: by a count, and by 120 ms for a slow device (a cap of titles needs far fewer tests)
    rounds: for (let r = 0; ; r++) { let any = false;
      for (const h of order) { const list = lists[h]; if (r >= list.length) continue; any = true;
        if (counts.roles >= cap) break rounds;
        const e = Ly.ents[list[r]], X0 = sx(e.x), Y0 = sy(e.y); if (X0 < 0 || Y0 < 0 || X0 > W || Y0 > H) continue;
        const row = rows[e.idx[0]], title = cleanTitle(row[1]), key = title.toLowerCase(); if (!title || seenT.has(key)) continue; if (screen && !many && (++tries > 900 + 30 * cap || ((tries & 7) === 0 && performance.now() - tLab > titleMs && (titlesCut = titleMs < 700, true)))) break rounds;
        const col = T.tintL ? tintOf(e) : ink;
        // the title (up to 2 lines of about 26 characters), then the company in brackets on its own line: a little smaller and dimmer
        const lines = roleLines(title, row, col);
        if (place(lines, cand(X0, Y0, lines), false, OPP, { self: [X0, Y0] })) { seenT.add(key); counts.roles++; ctx.globalAlpha = 0.95; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X0, Y0, 2.4 * ts, 0, 7); ctx.fill(); } }
      if (!any) break; }
  }
  // companies (companies map): next to their dot, right of it or else left, the companies with most open roles first; the companies
  // with none are labelled in the lens only
  if (!roles && (many || zoomed)) {
    const order = Ly.ents.map((e, k) => k).filter((k) => vis[k] && Ly.ents[k].name && (cn[k] > 0 || (lw && lw[k] > 0))).sort((a, b) => (lw ? lw[b] - lw[a] : 0) || cn[b] - cn[a]);
    for (const k of order) { if (counts.companies >= Math.round((many ? 300 : 12 * ez((relZ0 - 2.5) / 1.5)) * ks)) break; const e = Ly.ents[k], X0 = sx(e.x), Y0 = sy(e.y); if (X0 < 0 || Y0 < 0 || X0 > W || Y0 > H) continue;
      const nm = shortName(e.name); if (seenC.has(nm)) continue; seenC.add(nm);
      const col = T.tintL ? tintOf(e) : ink, rr = rcOf(k) + 3, lines = wrapText(coLabel(nm, cn[k]), 22, 2).map((t) => ({ t, fs: ENT_FS, face: 'italic 400', alpha: 0.9, color: col }));
      if (place(lines, cand(X0, Y0, lines), false, OPP, { self: [X0, Y0] })) counts.companies++; }
  }
  }
  if (screen) {   // the lens and the sampled points
    const r = st.size * BW, lx = sx(st.lens.x), ly = sy(st.lens.y); ctx.globalAlpha = 1; if (lensOn()) { ctx.strokeStyle = ink; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.arc(lx, ly, r, 0, 7); ctx.stroke(); ctx.setLineDash([]); }
    ctx.fillStyle = ink; const mk = REG && !lensOn() ? ez((relZ0 - 1.8) / 1.5) : 1; if (mk > 0.02) st.sample.forEach((k) => { ctx.globalAlpha = mk; if (lw && !roles && regOf(Ly)) { const e = Ly.ents[k]; if (!e) return; const X = sx(e.x), Y = sy(e.y); calmDot(ctx, X, Y, cn[k], '#ffffff', 1, ez(Math.log2(Math.max(1, relZ0)) / Math.log2(6))); ctx.globalAlpha = 0.9 * mk; ctx.strokeStyle = ink; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(X, Y, 3 + 2 * (cn[k] >= 20 ? 1.2 : cn[k] >= 5 ? 0.8 : 0.4), 0, 7); ctx.stroke(); ctx.fillStyle = ink; return; }   // linked companies: the calm dot of their size tier (not a big disc), a thin ring marks them   // with the shared regions the whole-map view is texture and labels only: the sampled points show once zoomed in or with the lens on
       const e = Ly.ents[k]; if (!e) return; ctx.beginPath(); ctx.arc(sx(e.x), sy(e.y), 4, 0, 7); ctx.fill(); });
  }
  return { shown, counts };
}

// ---- geography (optional: config geomap, one file for every scope). The shapes (countries, states) with their roles, the places with
// open roles and the companies, each at its true position (t = 0) or at its cartogram position (t = 1, by roles: an area's size follows
// its roles). The shapes' box at t is fitted to the map box (aspect kept, centred); every entity then takes the map units of the other views.
let GEO = null, geoLoading = null;
const geo = { view: GEO_VIEW0, t: 0.5, to: 0.5, mod: true, raf: 0, morph: false, lays: new Map(), data: new Map(), loading: new Map(), active: '', fade: null, fly: 0, dr: null };   // t: 0 the true map, 0.5 the moderate map, 1 by roles; mod: the file has the moderate map; morph: an animation runs (no labels meanwhile), heading to `to`
// geography pills and pins (atlas-geo-pills.js, loaded after the first geography draw): while on, the canvas leaves out its own area names, clusters and
// company dots (the pills, pins, header and list name them). On when config.json says geo_pills: true, or on the internal (preview) build; ?pills=1 and
// ?pills=0 decide for one visit. Off, or a module that does not load, keeps the classic labels.
const PILLS = { on: ((q) => (q === '1' ? true : q === '0' ? false : cfg.geo_pills === true || !!document.querySelector('.preview-flag')))(new URLSearchParams(location.search).get('pills')), mod: null, tried: false };
const geoHue = (q) => 240 + 170 * q, hueC = (h) => Math.round(h) / 137.508;   // the density ramp: deep blue (few), magenta, amber (many); hueC: a region index whose hue() is h (for star())
const STATE_DE = { 'DE-BW': 'Baden-Württemberg', 'DE-BY': 'Bayern', 'DE-BE': 'Berlin', 'DE-BB': 'Brandenburg', 'DE-HB': 'Bremen', 'DE-HH': 'Hamburg', 'DE-HE': 'Hessen', 'DE-MV': 'Mecklenburg-Vorpommern', 'DE-NI': 'Niedersachsen', 'DE-NW': 'Nordrhein-Westfalen', 'DE-RP': 'Rheinland-Pfalz', 'DE-SL': 'Saarland', 'DE-SN': 'Sachsen', 'DE-ST': 'Sachsen-Anhalt', 'DE-SH': 'Schleswig-Holstein', 'DE-TH': 'Thüringen',
  DE1: 'Baden-Württemberg', DE2: 'Bayern', DE3: 'Berlin', DE4: 'Brandenburg', DE5: 'Bremen', DE6: 'Hamburg', DE7: 'Hessen', DE8: 'Mecklenburg-Vorpommern', DE9: 'Niedersachsen', DEA: 'Nordrhein-Westfalen', DEB: 'Rheinland-Pfalz', DEC: 'Saarland', DED: 'Sachsen', DEE: 'Sachsen-Anhalt', DEF: 'Schleswig-Holstein', DEG: 'Thüringen' };   // ISO codes (older files) and NUTS codes
let deNames = null;
// a shape's name: countries in German through the browser's region names, the German states from the table above
const geoNameOf = (s) => { if (!isDe()) return s.name; if (s.kind === 'state' || s.kind === 'district') return s.de || STATE_DE[s.id] || s.name; try { deNames = deNames || new Intl.DisplayNames(['de'], { type: 'region' }); return deNames.of(s.id) || s.name; } catch (e) { return s.name; } };
// a company passes the field chips (any chip: its profile vector, its field text or its tags) and the Where scope (its rank in the scope order)
const SCOPE_RANKS = { bavaria: 0, germany: 1, europe: 2, worldwide: 3 };
function coFieldsOk(e) { if (!st.fields.size) return true; if (ix.fields.some((f, q) => st.fields.has(f) && e.f[q] >= 0.15)) return true;
  const fldStr = (e.field || '').toLowerCase(); for (const f of st.fields) { if (fldStr.includes(f.toLowerCase())) return true; }
  const co = coRows[e.slug]; if (co && co[9]) { for (const f of st.fields) { const fl = f.toLowerCase(); if (co[9].some((t) => t.toLowerCase().includes(fl))) return true; } }
  return false; }
function coScopeOk(e) { if (st.scope >= cfg.scopes.length - 1) return true; const co = coRows[e.slug]; if (!co) return true; return (SCOPE_RANKS[co[12]] ?? 3) <= st.scope; }
// the file: read on the first use of the view, once
// version 1: every scope in the one file, each its own map. Version 2: an index of levels (each with its box in Web Mercator world units and a file
// of its own), read as they are needed; they share one projection, so they are one map that is zoomed through (see geoActive)
function geoLoad() { if (!geoLoading) geoLoading = fetch(dataUrl(cfg.geomap)).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((j) => { GEO = j && (j.version === 1 || j.version === 2) ? j : null; geo.lays.clear();
  if (GEO && GEO.version === 2) { const top = geoLevels().slice(-1)[0]; return top ? geoFetchScope(top).then(() => GEO) : GEO; } return GEO; }).then(() => {
  geo.mod = !!(GEO && Object.values(GEO.scopes || {}).some((S) => S.moderate)); if (geoUni()) geo.t = geo.to = 0; else if (!geo.mod && geo.t === 0.5) geo.t = geo.to = 1;   // the zoomable map starts on the true map (seamless through the levels)
  const mb = document.querySelector('#atlas-morph [data-t="0.5"]'); if (mb) mb.hidden = !geo.mod; geoMarks(); if (GEO && geoUni()) placeLoad(); return GEO; }); return geoLoading; }
const geoUni = () => !!(GEO && GEO.version === 2);
const geoScopeData = (sid) => (geoUni() ? geo.data.get(sid) : GEO && GEO.scopes && GEO.scopes[sid]) || null;
// the levels, finest first (by the width of their box)
const geoLevels = () => Object.keys((GEO && GEO.scopes) || {}).filter((k) => GEO.scopes[k].box).sort((a, b) => (GEO.scopes[a].box[2] - GEO.scopes[a].box[0]) - (GEO.scopes[b].box[2] - GEO.scopes[b].box[0]));
function geoFetchScope(sid) { if (geo.data.has(sid)) return Promise.resolve(geo.data.get(sid)); if (geo.loading.has(sid)) return geo.loading.get(sid);
  const pr = fetch(dataUrl(cfg.geomap).replace(/[^/]*$/, GEO.scopes[sid].file)).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    .then((j) => { geo.loading.delete(sid); if (j) { geo.data.set(sid, j); geo.lays.delete(sid); if (st.mode === 'geo') requestAnimationFrame(() => draw()); } return j; });
  geo.loading.set(sid, pr); return pr; }
// the one frame of the levels: the widest level's box fitted into the map box (94 %), as { mx, my, p } in world units
function geoFrame() { const lv = geoLevels(), b = lv.length ? GEO.scopes[lv[lv.length - 1]].box : [0, 0, 1, 1]; return { mx: (b[0] + b[2]) / 2, my: (b[1] + b[3]) / 2, p: Math.min(BW * 0.94 / Math.max(b[2] - b[0], 1e-9), BH * 0.94 / Math.max(b[3] - b[1], 1e-9)) }; }
// the view in world units: its centre and width
function geoView() { const F = geoFrame(); return { x: F.mx + (st.z.cx - 0.5) * BW / F.p, y: F.my + (st.z.cy - 0.5) * BH / F.p, w: BW / (F.p * st.z.s) }; }
// the level drawn: the finest one whose box holds the middle of the view and is (nearly) as wide as the view; read when first needed (the
// next coarser one is drawn meanwhile). With a distortion the levels do not meet (each warps its own extent), so the box must cover the view
function geoActive() { const v = geoView(), thr = geo.t > 0.02 ? 0.98 : 0.6; let pickd = '';
  for (const sid of geoLevels()) { const b = GEO.scopes[sid].box; if (v.x < b[0] || v.x > b[2] || v.y < b[1] || v.y > b[3] || b[2] - b[0] < thr * v.w) continue;
    if (geo.data.has(sid)) { pickd = sid; break; } geoFetchScope(sid); }
  if (!pickd) pickd = geoLevels().slice().reverse().find((sid) => geo.data.has(sid)) || '';
  if (pickd !== geo.active) { const from = geo.active; geo.active = pickd;
    if (from) { geo.fade = { from, t0: performance.now() }; const tick = () => { if (!geo.fade) return; draw(); if (performance.now() - geo.fade.t0 < 360) requestAnimationFrame(tick); else { geo.fade = null; draw(); } }; requestAnimationFrame(tick); }
    if (sel && sel.ly && sel.ly.kind === 'geo') hidePop(); setTimeout(() => { if (st.mode === 'geo') resample(); }, 0); }
  return pickd; }
// the Where button that names the view (owner 2026-11-30: after a deep link, a zoom past a scope or the back button the highlighted
// button must match the map): among the scopes whose box holds the view's centre, the one whose width is closest to the view's (on a log
// scale); the whole world when none holds it. Only the highlight follows: nothing is fetched or flown.
function geoScopeOfView() { if (!geoUni() || !GEO.scopes) return -1; const v = geoView(); let best = -1, bd = Infinity;
  cfg.scopes.forEach((sc, k) => { const g = GEO.scopes[sc.id]; if (!g || !g.box) return; const b = g.box; if (v.x < b[0] || v.x > b[2] || v.y < b[1] || v.y > b[3]) return;
    const d = Math.abs(Math.log((b[2] - b[0]) / Math.max(1e-9, v.w))); if (d < bd) { bd = d; best = k; } });
  if (best < 0) best = cfg.scopes.findIndex((sc) => sc.id === 'worldwide');
  return best; }
function geoScopeSync() { const k = geoScopeOfView(); if (k < 0 || k === st.scope) return; st.scope = k; $('atlas-scope').value = String(k); }
// the view onto a level's box (its centre, the zoom that fits it)
function geoBoxZ(sid) { const F = geoFrame(), b = GEO.scopes[sid].box;
  return { s: Math.max(1, Math.min(BW * 0.94 / ((b[2] - b[0]) * F.p), BH * 0.94 / ((b[3] - b[1]) * F.p))), cx: 0.5 + ((b[0] + b[2]) / 2 - F.mx) * F.p / BW, cy: 0.5 + ((b[1] + b[3]) / 2 - F.my) * F.p / BH }; }
// fly to a view: the zoom on a log scale, the centre so that the path stays in sight; the levels switch on the way (drawn live, not from bitmaps)
function geoFly(z1, then) { cancelAnimationFrame(geo.fly); const z0 = { ...st.z }; if (noMotion()) { st.z = z1; draw(); if (then) then(); return; }
  const t0 = performance.now(), ms = 700 + 160 * Math.min(4, Math.abs(Math.log2(z1.s / z0.s)));
  const step = (now) => { const p = Math.min(1, (now - t0) / ms), e = easeIO(p), s1 = z0.s * (z1.s / z0.s) ** e, q = z0.s === z1.s ? e : (1 / z0.s - 1 / s1) / (1 / z0.s - 1 / z1.s);
    st.z = { s: s1, cx: z0.cx + (z1.cx - z0.cx) * q, cy: z0.cy + (z1.cy - z0.cy) * q }; draw(); if (p < 1) geo.fly = requestAnimationFrame(step); else if (then) then(); };
  geo.fly = requestAnimationFrame(step); }
const maxZoom = () => (st.mode === 'geo' && geoUni() ? 4000 : 24);
const minZoom = () => (st.mode === 'geo' ? 1 : 0.8);   // the role and company maps may zoom out a little below the map box, so the default fit leaves empty space around all points
// a scope's layer: its shapes (q: the density rank, -1 with no role), its places (q: the rank by roles) and its companies (the catalogue entity
// with the geo position, so the company cards work); coAt: the companies at each place, within 1.2 % of the box (by their geo position)
function geoLayer(sid) { if (geo.lays.has(sid)) return geo.lays.get(sid);
  const S = geoScopeData(sid) || {};
  const shapes = (S.shapes || []).map((s) => { let a = 0; for (const r of s.rings) { let q = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) q += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); a += Math.abs(q) / 2; } return { ...s, area: a, q: -1, path: null, pr: [], lx: 0, ly: 0 }; });
  // the German counties over the states (NUTS3 of the shared place module, carried in the germany and bavaria scopes; geomap moves them with the
  // cartogram): drawn from the county zoom on, coloured by their own counts (see paintGeo)
  const counties = (S.counties || []).map((s) => ({ ...s, kind: 'county', path: null, pr: [], lx: 0, ly: 0 }));
  // edge: a shape the level's box cuts (a neighbour shown for context); on the true map the coarser level draws it instead (no seam at the box)
  shapes.forEach((s) => { s.edge = s.rings.some((r) => r.some((v) => v[0] <= 1e-4 || v[1] <= 1e-4 || v[0] >= (S.w || 1) - 1e-4 || v[1] >= (S.h || 1) - 1e-4)); });
  const places = (S.places || []).map((p) => ({ id: 'pl:' + p.id, place: true, name: p.name, n: p.n, idx: [], slug: null, c1: 0, c2: 0, gx: p.x, gy: p.y, hx: p.mx ?? (p.x + p.cx) / 2, hy: p.my ?? (p.y + p.cy) / 2, kx: p.cx, ky: p.cy, x: 0, y: 0 }));
  const byN = [...places].sort((a, b) => a.n - b.n); byN.forEach((e, i) => { e.q = byN.length > 1 ? i / (byN.length - 1) : 0.5; });
  const cos = (S.companies || []).map((c) => { const e = coBy.get(c.slug), base = e ? { ...e } : { id: 'co:' + c.slug, slug: c.slug, name: c.slug, about: '', field: '', idx: [], vec: null, c1: 0, c2: 0, f: new Float32Array(ix.fields.length) }; const own0 = c.cc ? { cc: c.cc } : {}, own = c.ids ? { idx: c.ids.map((id) => idIndex.get(id)).filter((i) => i !== undefined), ...(c.b ? { id: base.id + '@' + c.b, branch: c.b } : {}) } : {};
    if (c.k) { own.kind = c.k; own.name = base.name + ' · ' + (c.pn || '') + (c.k === 'past' ? ' (past roles' + (c.h ? ': ' + c.h : '') + ')' : c.k === 'addr' ? ' (location on file)' : ''); if (!c.b) own.id = base.id + '@' + c.k + (c.pn || ''); own.idx = own.idx || []; }   // a branch (or the headquarters beside branches) stands for the roles listed
    return { ...base, ...own0, ...own, gx: c.x, gy: c.y, hx: c.mx ?? (c.x + c.cx) / 2, hy: c.my ?? (c.y + c.cy) / 2, kx: c.cx, ky: c.cy, x: 0, y: 0 }; });
  // companies on one and the same point (a catalogue with only a city centre for them) stay there, as one stack: drawn as one dot with their
  // number beside it (see paintGeo), not spread into a made-up pattern
  cos.forEach((e) => { e.spot = e.gx.toFixed(4) + ',' + e.gy.toFixed(4); });
  const coAt = new Map(); cos.forEach((c, j) => { let best = -1, bd = 0.012 ** 2; places.forEach((p, i) => { const d = (p.gx - c.gx) ** 2 + (p.gy - c.gy) ** 2; if (d < bd) { bd = d; best = i; } }); if (best >= 0) { if (!coAt.has(best)) coAt.set(best, []); coAt.get(best).push(places.length + j); } });
  const V = []; if (shapes.length) shapes.forEach((s) => s.rings.forEach((r) => r.forEach((v) => V.push(v[0], v[1], v[4] ?? (v[0] + v[2]) / 2, v[5] ?? (v[1] + v[3]) / 2, v[2], v[3])))); else [...places, ...cos].forEach((e) => V.push(e.gx, e.gy, e.hx, e.hy, e.kx, e.ky));
  const lakes = (S.lakes || []).filter((l) => l.rings && l.rings.length && l.rings[0].length > 2); if (lakes.length || S.water_source) WATER_CREDIT = L('© OpenStreetMap contributors · Natural Earth · © BKG (VG250)', '© OpenStreetMap-Mitwirkende · Natural Earth · © BKG (VG250)');
  const rivers = (S.rivers || []).filter((r) => r.pts && r.pts.length > 1), box = S.box || (GEO.scopes[sid] || {}).box || null;
  const Lg = { kind: 'geo', sid, shapes, counties, rivers, lakes, box, k: box && S.w ? (box[2] - box[0]) / S.w : 1, ents: [...places, ...cos], n: places.length + cos.length, coAt, nMax: Math.max(1, ...places.map((p) => p.n)), V: Float64Array.from(V), key: '', pkey: '', fit: null, rpath: null };
  geo.lays.set(sid, Lg); return Lg; }
// a coordinate at t from its true (a), moderate (m) and full (k) value: 0 to 0.5 true to moderate, 0.5 to 1 moderate to full
const geoAt = (a, m, k, t) => (t <= 0.5 ? a + (m - a) * 2 * t : m + (k - m) * (2 * t - 1));
// ---- place map A (coordinator 2026-11-14, option 1): the shared place module (./place/place.esm.js, a generated copy of the transitions page's
// place.esm.js at 3b92e864cb) on this page's own canvas. ONE source for the numbers: the board's place file (places-v1.json, one row per open
// role: located / country-only / none). Located roles are counted in areas by point in polygon on the module's shapes (countries and German
// states from the world and Europe outline files, NUTS3 counties and Singapore's planning areas once the view is under about 11 degrees);
// country-only roles are a figure on their country, never points. Areas: 7 blue classes per level, grey for none. From city zoom (MapLibre
// zoom 7.5 on this canvas's width) the located roles are clusters (supercluster, as map-proto's MapLibre clusters) in the same colours.
const PA = { M: null, D: null, gi: null, ctl: null, pv: null, ready: false, detail: false, hires: new Set(), detailAsked: false, loading: null, key: '', n: new Map(), sc: null, circles: [], inView: null, base: '',
  ne: new Set(), neGen: 0, neIdx: undefined, neAsk: new Set(), neLog: [] };
const PA_DETAIL_DEG = 11;
// Natural Earth 10m detail (owner 2026-11-30, item 14): under NE_DEG degrees of view every country in view loads its own file once (finer outline,
// admin-1 regions as its state level), from the site's assets folder next to this module (assets/geo/ne10m/, index.json + countries/<CC>.json; a
// site without it keeps today's outlines). Nothing is fetched above NE_DEG, so the world view stays as light as before.
const NE_DEG = 25, NE_BASE = new URL('geo/ne10m/', import.meta.url).href, NE_BIG = 150000;
const paSm = (t) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
// the view's true width in degrees of longitude (the whole canvas, not only the map box), and its MapLibre zoom on this canvas (PlaceA.viewDeg inverted)
const geoDeg = () => { if (!geoUni()) return 360 / Math.max(1, st.z.s); const F = geoFrame(); return 360 * W / (F.p * st.z.s); };
const BOTH_DEG = 7;   // Both draws the company dots from the Bavaria zoom (a view about 7 degrees wide) and closer; wider (Europe, the world) it is the areas
const geoLook = () => (geo.view === 'areas' || geo.view === 'dense' ? 'areas' : geo.view);   // what is drawn now: the areas canvas (the dense view draws the company dots over it)
const paZoom = (deg) => Math.log2(360 * W / (512 * Math.max(1e-9, deg)));
const paTier = (deg) => (deg > 25 ? 'country' : deg > 8.9 || !PA.detail ? 'state' : 'county');   // the name and legend level of PlaceA (states until the county detail is in)
const paLevelOf = (s) => (s.kind === 'country' ? 'country' : s.kind === 'state' ? 'state' : 'county');
// a shape's unit in the place module (its count n and class colour rgb); a county before the detail is in: its state
function paUnit(s) { if (!PA.ready) return null; const lv = paLevelOf(s), u = PA.n.get(lv + ':' + s.id); if (u) return u; return lv === 'county' && !PA.detail ? PA.n.get('state:' + String(s.id).slice(0, 3)) || null : null; }
// world Mercator (0..1) -> screen px on the true map
function paXY(wx, wy) { const F = geoFrame(); return [sx(0.5 + (wx - F.mx) * F.p / BW), sy(0.5 + (wy - F.my) * F.p / BH)]; }
function placeLoad() {
  if (PA.loading) return PA.loading;
  if (PILLS.on && !PILLS.pre) PILLS.pre = import('./atlas-geo-pills.js').catch(() => null);   // beside the place data, so the pills can stand when it is ready
  const lv = geoLevels(), top = GEO.scopes.worldwide ? 'worldwide' : lv[lv.length - 1], eu = GEO.scopes.europe ? 'europe' : lv[lv.length - 2];
  PA.base = dataUrl(cfg.geomap).replace(/[^/]*$/, '');
  PA.loading = Promise.all([import('./place/place.esm.js?v=c018fe762b-p1'), fetch(PA.base + 'places-v1.json').then((r) => (r.ok ? r.json() : null)).catch(() => null), import('./vendor/supercluster.min.js').catch(() => null)])
    .then(async ([M, pv]) => {
      if (!pv || !Array.isArray(pv.rows) || !top || !eu) { console.warn('[place] no place file; the areas stay grey'); return null; }
      // the module's input, from the place file alone (one row per role id; the module reads the id, the company and the country of a row)
      const coIx = new Map(), companies = [], prow = [], galaxy = {};
      for (const r of pv.rows) { let c = coIx.get(r[1]); if (c === undefined) { c = companies.length; coIx.set(r[1], c); companies.push([r[1], r[1]]); } prow.push([r[0], '', c, 0, 0, 0, r[2] || '', 0, 0, 0, 0, '']); galaxy[r[0]] = 1; }
      const D = M.PlaceData.prepareFromPlaces(pv, { postings: { rows: prow, companies }, galaxy }), gi = M.PlaceData.geoInput(D);
      await Promise.all([geoFetchScope(top), geoFetchScope(eu)]);   // the outline files once: the module's own fetch below then reads the browser cache
      await M.loadGeo([PA.base + GEO.scopes[top].file, PA.base + GEO.scopes[eu].file], gi.counts, gi.pts, { place: (landOf) => { const r = M.PlaceData.snapOwn(D, landOf); gi.refresh(); return r; } });
      Object.assign(PA, { M, D, gi, pv, ctl: M.PlaceA.create({ map: null, D }), ready: true, key: '' });
      // the county detail re-runs the coast snap on the outlines it brings; the Natural Earth decision (own position) is applied again after it
      M.GEO.onDetail = () => { PA.detail = true; if (M.GEO.neLoaded && M.GEO.neLoaded.size) { M.PlaceData.applyCountryDetail(D, M.GEO); gi.refresh(); PA.neGen++; } (M.GEO.hiresIds ? Promise.resolve({ shapes: M.GEO.hiresIds.map((id) => ({ id })) }) : fetch(PA.base + 'countries_hires.json').then((r) => r.json())).then((h) => { PA.hires = new Set(h.shapes.map((x) => x.id).filter((id) => id !== 'DE')); if (st.mode === 'geo') draw(); }).catch(() => {}); PA.key = ''; placeRecount(); if (st.mode === 'geo') draw(); };
      placeRecount(); if (st.mode === 'geo') draw(); return PA; })
    .catch((e) => { console.warn('[place] place module not loaded', e); return null; });
  return PA.loading; }
// the county detail (NUTS3, Singapore's planning areas, finer outlines outside Europe): loaded once, the first time the view is under about 11 degrees
function placeDetail() { if (!PA.ready || PA.detailAsked) return; PA.detailAsked = true;
  PA.M.loadGeoDetail({ shapes: [PA.base + 'levels_l3.json', PA.base + 'levels_extra.json'], hires: PA.base + 'countries_hires.json' }).catch((e) => { console.warn('[place] county detail not loaded', e); }); }
// the Natural Earth files of the countries in view (under NE_DEG; each once): a country is in view when one of its rings' boxes meets the canvas (so
// Kaliningrad does not count as Russia's whole box); a big file (over NE_BIG bytes) only when its rings cover at least 2 % of the view. Germany's file
// gives its outline for the country test only (it keeps its NUTS states and counties); every other country gets its outline and its regions.
// Only for a view that rests (400 ms without a change): a fly or a fit passes through views that are never looked at.
function neWant() { if (!PA.ready) return; const k = [st.z.s, st.z.cx, st.z.cy, W, H].join('|'); if (k === PA.neView) return; PA.neView = k; clearTimeout(PA.neT);
  PA.neT = setTimeout(() => { if (st.mode === 'geo' && geoDeg() < NE_DEG) neLoadView(); }, 400); }
function neLoadView() {
  if (PA.neIdx === undefined) { PA.neIdx = null; fetch(NE_BASE + 'index.json').then((r) => (r.ok ? r.json() : null)).then((j) => { PA.neIdx = j && Array.isArray(j.files) ? new Map(j.files.map((f) => [f.id, f])) : false; if (PA.neIdx && st.mode === 'geo' && geoDeg() < NE_DEG) neLoadView(); }).catch(() => { PA.neIdx = false; }); }
  if (!PA.neIdx) return; const G = PA.M.GEO, U = G.U, F = geoFrame(), v = geoView(), hw = W / (F.p * st.z.s) / 2 * U, hh = H / (F.p * st.z.s) / 2 * U, X0 = v.x * U - hw, X1 = v.x * U + hw, Y0 = v.y * U - hh, Y1 = v.y * U + hh, va = (X1 - X0) * (Y1 - Y0);
  for (const c of G.countries) { if (PA.neAsk.has(c.id)) continue; const f = PA.neIdx.get(c.id); if (!f) continue; let a = 0;
    for (const q of c.rbb || [c.bb]) { const w = Math.min(X1, q[2]) - Math.max(X0, q[0]), h = Math.min(Y1, q[3]) - Math.max(Y0, q[1]); if (w > 0 && h > 0) a += w * h; }
    if (!(a > 0) || (f.bytes > NE_BIG && a < 0.02 * va)) continue;
    PA.neAsk.add(c.id); const t0 = performance.now(), cc = c.id;
    PA.M.loadCountryDetail(NE_BASE + f.file, cc, { regions: cc !== 'DE', ccOf: (i) => PA.D.cc[i] }).then((r) => { if (!r) return; PA.neLog.push({ ...r, bytes: f.bytes, ms: Math.round(performance.now() - t0) }); if (cc !== 'DE' && r.outline) PA.ne.add(cc);
      PA.M.PlaceData.applyCountryDetail(PA.D, G); PA.gi.refresh(); PA.neGen++; placeRecount(); if (st.mode === 'geo') draw(); }); } }
// the country of a point by the loaded Natural Earth outlines (null where none is loaded or the point lies in none)
function neCountryAt(lon, lat) { if (!PA.ready || !PA.M.GEO.neLoaded || !PA.M.GEO.neLoaded.size) return null; const G = PA.M.GEO, U = G.U, r = lat * Math.PI / 180, x = (lon + 180) / 360 * U, y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * U, cx = PA.cx || (PA.cx = document.createElement('canvas').getContext('2d'));
  for (const c of G.countries) { const b = c.neBb; if (!b || x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue; if (cx.isPointInPath(c.nePath, x, y, 'evenodd')) return c.id; } return null; }
// the selection (the field chips; the place file holds every open role of the public board) and its counts, colours and clusters
function placeRecount() { if (!PA.ready) return; const fk = [...st.fields].sort().join(',') + '|' + (PA.detail ? 1 : 0) + '|' + PA.neGen; if (fk === PA.key) return; PA.key = fk;
  const D = PA.D, ff = st.fields.size ? [...st.fields].map((f) => ix.fields.indexOf(f)).filter((q) => q >= 0) : null;
  for (let i = 0; i < D.N; i++) { if (!ff) { D.sel[i] = 1; continue; } const j = idIndex.get(D.ids[i]); D.sel[i] = j !== undefined && ff.some((q) => ix.attrs[j][4] >> q & 1) ? 1 : 0; }
  const G = PA.M.GEO; PA.M.PlaceData.recount(D, G); PA.n = new Map();
  for (const [lv, list] of [['country', G.countries], ['state', G.states], ['county', G.counties], ['region', G.regions || []]]) for (const x of list) PA.n.set(lv + ':' + x.id, x);
  PA.sc = null; PA.inView = null; geo.lays.forEach((Lg) => { Lg.pkey = ''; }); }
// the located, selected roles clustered for the view (radius 45 px at 512 px tiles and up to zoom 11, as map-proto's MapLibre clusters)
function paClusters(zoom) { const SC = globalThis.Supercluster; if (!PA.ready || !SC) return [];
  if (!PA.sc) { const D = PA.D, pts = []; for (let i = 0; i < D.N; i++) if (D.cat[i] === 1 && D.sel[i]) pts.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [D.lon[i], D.lat[i]] } });
    PA.sc = new SC({ radius: 45, maxZoom: 11 }).load(pts); }
  const F = geoFrame(), v = geoView(), hw = W / (F.p * st.z.s) / 2, hh = H / (F.p * st.z.s) / 2, lon = (x) => Math.max(-180, Math.min(180, x * 360 - 180)), lat = (y) => Math.max(-85, Math.min(85, 180 / Math.PI * Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))));
  return PA.sc.getClusters([lon(v.x - hw), lat(v.y + hh), lon(v.x + hw), lat(v.y - hh)], Math.max(0, Math.min(16, Math.floor(zoom)))); }
// the located, selected roles in the view (the identity strip), cached per view
function paInView() { if (!PA.ready) return 0; const F = geoFrame(), v = geoView(), hw = W / (F.p * st.z.s) / 2, hh = H / (F.p * st.z.s) / 2, key = [v.x, v.y, hw, hh, PA.key].join('|');
  if (PA.inView && PA.inView.key === key) return PA.inView.n; const D = PA.D, T = PA.gi.pts.T; let n = 0;
  for (let i = 0; i < D.N; i++) if (D.cat[i] === 1 && D.sel[i]) { const x = T[2 * i], y = T[2 * i + 1]; if (x >= v.x - hw && x <= v.x + hw && y >= v.y - hh && y <= v.y + hh) n++; }
  PA.inView = { key, n }; return n; }
// the identity strip: selection = located + country-only + no place, the located ones in view; the difference to the board's in-scope place file
function paStrip() { if (!PA.ready) return PA.loading ? L('Counting the open roles by place…', 'Zähle die offenen Stellen nach Ort …') : '';
  const D = PA.D, c = D.cnt, f = (n) => n.toLocaleString(isDe() ? 'de-DE' : 'en'), iv = geoUni() ? paInView() : undefined;
  const main = isDe() ? `Auswahl <b>${f(D.nSel)}</b> = <b>${f(c.located)}</b> mit echtem Ort + <b>${f(c.country)}</b> nur mit Land (eine Zahl am Land, keine Punkte) + <b>${f(c.none)}</b> ohne Ort` + (iv === undefined ? '' : ` · <b>${f(iv)}</b> im Blick`)
    : PA.ctl.stripHtml(iv);
  const cmp = PA.pv && PA.pv.compare, rows = cmp && cmp.counts && cmp.counts.rows, diff = rows ? Math.abs(D.nSel - rows) : 0;
  const sub = st.fields.size || !rows || !diff ? '' : L(`This page counts the public board's open roles; the map prototype counts the board's in-scope postings, so totals differ by ${f(diff)}.`,
    `Diese Seite zählt die offenen Stellen des öffentlichen Boards; der Kartenprototyp zählt die Stellen im Fokus des Boards, daher unterscheiden sich die Summen um ${f(diff)}.`);
  return main + (sub ? `<span class="sub">${sub}</span>` : ''); }
// the area legend of the level in view (its class bounds), as PlaceA's legend
function paLegend(tier, clustersOn) { if (!PA.ready || !GEO_SHADE.on) return ''; const rows = PA.M.legendRows(tier); if (!rows.length) return '';
  const dens = !!(PA.M.GEO.breaks && PA.M.GEO.breaks.dens);
  if (dens) return `<span class="atlas-legend"><b>${L('Open roles per 1,000 km²', 'Offene Stellen je 1.000 km²')}</b> <span style="white-space:nowrap;margin-right:6px">${L('fewer', 'weniger')}</span>${rows.map(([col, t]) => `<span style="white-space:nowrap" title="${esc(t)}"><span style="display:inline-block;width:16px;height:10px;background:${col};vertical-align:-1px"></span></span>`).join('')}<span style="white-space:nowrap;margin:0 8px 0 6px">${L('more', 'mehr')}</span>`
    + `<span style="white-space:nowrap;margin-right:8px;opacity:.85">${rows.filter((r, k) => k % 2 === 0).map((r) => r[1]).join(' · ')}</span>`
    + `<span style="white-space:nowrap;margin-right:8px"><span style="display:inline-block;width:10px;height:10px;background:rgb(26,28,36);border:1px solid currentColor;margin:0 3px 0 0;vertical-align:-1px;opacity:.6"></span>${L('none', 'keine')}</span>`
    + `<span style="opacity:.85">${L('One scale for every area and level. The colour marks the country; roles known only by their country are spread evenly over it.', 'Eine Skala für alle Flächen und Ebenen. Die Farbe kennzeichnet das Land; Stellen nur mit Land sind gleichmäßig darüber verteilt.')}</span></span>`;
  const name = { country: L('Countries', 'Länder'), state: L('States', 'Bundesländer'), county: L('Counties', 'Kreise') }[tier];
  return `<span class="atlas-legend"><b>${name}: ${L('open roles per area', 'offene Stellen je Fläche')}</b> ${rows.map(([col, t]) => `<span style="white-space:nowrap;margin-right:8px"><span style="display:inline-block;width:10px;height:10px;background:${col};margin:0 3px 0 0;vertical-align:-1px"></span>${t}</span>`).join('')}`
    + `<span style="white-space:nowrap;margin-right:8px"><span style="display:inline-block;width:10px;height:10px;background:rgb(26,28,36);border:1px solid currentColor;margin:0 3px 0 0;vertical-align:-1px;opacity:.6"></span>${L('none', 'keine')}</span>`
    + (clustersOn ? `<span style="white-space:nowrap;opacity:.8">${L('clusters: same colours', 'Gruppen: dieselben Farben')}</span>` : '') + '</span>'; }
const geoLay = () => { const sc = cfg.scopes[st.scope], Lg = geoLayer(geoUni() ? geoActive() : sc ? sc.id : ''); geoSync(Lg); return Lg; };
// the layer at the morph t, fitted to the map box BW x BH: the box of the shapes at t (of the places when there are none), its centre and one
// scale for both axes (94 % of the box, aspect kept); every entity takes its position in map units (see sx and sy)
function geoSync(Lg) { const t = geo.t, key = t + '|' + BW + '|' + BH; if (Lg.key === key) return; Lg.key = key;
  if (geoUni() && Lg.box) {   // one frame for every level: a level's units go to world units through its box (x = box[0] + x * k)
    const F = geoFrame(), f = Lg.fit = { mx: (F.mx - Lg.box[0]) / Lg.k, my: (F.my - Lg.box[1]) / Lg.k, p: F.p * Lg.k };
    for (const e of Lg.ents) { const x = geoAt(e.gx, e.hx, e.kx, t), y = geoAt(e.gy, e.hy, e.ky, t); e.x = 0.5 + (x - f.mx) * f.p / BW; e.y = 0.5 + (y - f.my) * f.p / BH; }
    return; }
  const V = Lg.V; let X0 = Infinity, X1 = -Infinity, Y0 = Infinity, Y1 = -Infinity;
  for (let i = 0; i < V.length; i += 6) { const x = geoAt(V[i], V[i + 2], V[i + 4], t), y = geoAt(V[i + 1], V[i + 3], V[i + 5], t); if (x < X0) X0 = x; if (x > X1) X1 = x; if (y < Y0) Y0 = y; if (y > Y1) Y1 = y; }
  if (X0 === Infinity) { X0 = Y0 = 0; X1 = Y1 = 1; }
  const f = Lg.fit = { mx: (X0 + X1) / 2, my: (Y0 + Y1) / 2, p: Math.min(BW * 0.94 / Math.max(X1 - X0, 1e-9), BH * 0.94 / Math.max(Y1 - Y0, 1e-9)) };
  for (const e of Lg.ents) { const x = geoAt(e.gx, e.hx, e.kx, t), y = geoAt(e.gy, e.hy, e.ky, t); e.x = 0.5 + (x - f.mx) * f.p / BW; e.y = 0.5 + (y - f.my) * f.p / BH; } }
// the shapes as paths in screen pixels at the view and t (cached until one changes); s.pr: their rings in pixels (for the lens: which shape it is
// over); s.lx, s.ly: the label point (the middle of the largest ring)
function geoPaths(Lg) { const key = [geo.t, W, H, BW, BH, st.z.s, st.z.cx, st.z.cy].join('|'); if (Lg.pkey === key) return; Lg.pkey = key;
  const t = geo.t, f = Lg.fit, X = (x) => sx(0.5 + (x - f.mx) * f.p / BW), Y = (y) => sy(0.5 + (y - f.my) * f.p / BH);
    for (const s of Lg.counties.length ? Lg.shapes.concat(Lg.counties) : Lg.shapes) { const path = new Path2D(); s.pr = []; let big = null;
    if (geoUni() && t < 0.02) { if (!s.tb) s.tb = s.rings.map((r) => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const v of r) { if (v[0] < a) a = v[0]; if (v[0] > c) c = v[0]; if (v[1] < b) b = v[1]; if (v[1] > d) d = v[1]; } return [a, b, c, d]; });
      const on = s.tb.some((q) => !(X(q[2]) < -20 || X(q[0]) > W + 20 || Y(q[3]) < -20 || Y(q[1]) > H + 20)); if (!on) { s.path = path; s.lx = s.ly = 0; s.ar = 0; continue; } }   // off screen on the true map: skipped
    for (let ri = 0; ri < s.rings.length; ri++) { const r = s.rings[ri];
      if (s.tb && geoUni() && t < 0.02) { const q0 = s.tb[ri]; if (X(q0[2]) < -20 || X(q0[0]) > W + 20 || Y(q0[3]) < -20 || Y(q0[1]) > H + 20) continue; }   // a ring off screen (true map only: its box is the true one, under a distortion the ring may be in view)
      const q = []; let px = NaN, py = NaN;   // points closer than 0.6 px to the last one kept are left out (a fine outline seen from far)
      for (let i = 0; i < r.length; i++) { const v = r[i], x = X(geoAt(v[0], v[4] ?? (v[0] + v[2]) / 2, v[2], t)), y = Y(geoAt(v[1], v[5] ?? (v[1] + v[3]) / 2, v[3], t));
        if (i && i < r.length - 1 && Math.abs(x - px) < 0.6 && Math.abs(y - py) < 0.6) continue; q.push(x, y); px = x; py = y; }
      if (q.length < 6) continue;
      path.moveTo(q[0], q[1]); for (let i = 2; i < q.length; i += 2) path.lineTo(q[i], q[i + 1]); path.closePath(); s.pr.push(q); if (!big || q.length > big.length) big = q; }
    s.path = path; s.lx = s.ly = 0; s.ar = 0;
    if (big) { const [lx, ly, ar] = labelPoint(big); s.lx = lx; s.ly = ly; s.ar = ar; } }
  // the rivers: one path per band (rank <= 3 the big ones; 4 to 9 always; 10 and 11 from zoom 1.5; 12 and up from zoom 2.5); drawn in constant screen pixels
  const rb = (r) => (r.rank <= 3 ? 0 : r.rank <= 9 ? 1 : r.rank <= 11 ? 2 : 3); Lg.inPath = null;
  Lg.rpath = [new Path2D(), new Path2D(), new Path2D(), new Path2D()]; for (const r of Lg.rivers) { const P2 = Lg.rpath[rb(r)]; r.pts.forEach((v, i) => { const x = X(geoAt(v[0], v[4] ?? (v[0] + v[2]) / 2, v[2], t)), y = Y(geoAt(v[1], v[5] ?? (v[1] + v[3]) / 2, v[3], t)); if (i) P2.lineTo(x, y); else P2.moveTo(x, y); }); }
  Lg.rnames = new Map(); for (const r of Lg.rivers) { if (!RIVER_NAMES[r.name] || r.pts.length < 2) continue; const q = []; for (const v of r.pts) q.push(X(geoAt(v[0], v[4] ?? (v[0] + v[2]) / 2, v[2], t)), Y(geoAt(v[1], v[5] ?? (v[1] + v[3]) / 2, v[3], t))); let a = Lg.rnames.get(r.name); if (!a) Lg.rnames.set(r.name, (a = [])); a.push(q); }   // the polylines (pixels) of the rivers that carry a name (see riverNames)
  // the lakes (when the file has them): the first ring is the shore, the others islands (even-odd); rank 1 to 3 always, 4 and 5 from zoom 1.5, 6 from zoom 3
  Lg.lpath = [new Path2D(), new Path2D(), new Path2D()]; Lg.lname = [];
  for (const lk of Lg.lakes || []) { const band = lk.rank <= 3 ? 0 : lk.rank <= 5 ? 1 : 2, P2 = Lg.lpath[band]; let cx = 0, cy = 0, n = 0;
    lk.rings.forEach((r, ri) => { r.forEach((v, i) => { const x = X(geoAt(v[0], v[4] ?? (v[0] + v[2]) / 2, v[2], t)), y = Y(geoAt(v[1], v[5] ?? (v[1] + v[3]) / 2, v[3], t)); if (ri === 0) { cx += x; cy += y; n++; } if (i) P2.lineTo(x, y); else P2.moveTo(x, y); }); P2.closePath(); });
    if (n && lk.rank <= 3 && lk.name) Lg.lname.push({ t: lk.name, x: cx / n, y: cy / n, km2: lk.km2 || 0 }); } }
// the label point of a shape's largest ring (a flat px list): the area-weighted centroid when it lies inside the ring, else the sample of a
// 12 x 12 grid inside the ring that is farthest from its edge (the edge's vertices, at most 64). Also the ring's on-screen area
function labelPoint(q) { const n = q.length / 2; let A = 0, cx = 0, cy = 0, a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (let i = 0; i < n; i++) { const j = (i + 1) % n, x0 = q[2 * i], y0 = q[2 * i + 1], x1 = q[2 * j], y1 = q[2 * j + 1], cr = x0 * y1 - x1 * y0; A += cr; cx += (x0 + x1) * cr; cy += (y0 + y1) * cr; a = Math.min(a, x0); c = Math.max(c, x0); b = Math.min(b, y0); d = Math.max(d, y0); }
  const ar = Math.abs(A) / 2; if (!ar) return [(a + c) / 2, (b + d) / 2, 0];
  const gx = cx / (3 * A), gy = cy / (3 * A); if (inRings([q], gx, gy)) return [gx, gy, ar];
  const step = Math.max(1, Math.floor(n / 64)), ev = []; for (let i = 0; i < n; i += step) ev.push(q[2 * i], q[2 * i + 1]);
  let best = [(a + c) / 2, (b + d) / 2], bd = -1;
  for (let i = 1; i <= 12; i++) for (let j = 1; j <= 12; j++) { const x = a + (c - a) * i / 13, y = b + (d - b) * j / 13; if (!inRings([q], x, y)) continue;
    let m = Infinity; for (let k = 0; k < ev.length; k += 2) m = Math.min(m, (ev[k] - x) ** 2 + (ev[k + 1] - y) ** 2); if (m > bd) { bd = m; best = [x, y]; } }
  return [best[0], best[1], ar]; }
// is the point inside the rings (even-odd: holes and islands count as the rings give them)
const inRings = (rings, x, y) => { let c = false; for (const q of rings) for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) { const xi = q[i], yi = q[i + 1], xj = q[j], yj = q[j + 1]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
const geoShapeAt = (Lg, X, Y) => Lg.shapes.find((s) => s.pr.length && inRings(s.pr, X, Y)) || null;
// a shape's fill: the class colour of its level (countries, German states, counties: 7 blue classes each, from the place file's counts; see
// placeRecount), grey when it has no open role (and while the place file loads)
// the Places map's one palette: every area is the same dark blue (a step darker and flatter outside the selected scope); the density shading (open roles per km2) is an option under
// Map options, off by default, a single-hue ramp of this palette; no per-country or amber/brown ramp
const geoInScope = (id) => { const sc = (cfg.scopes[st.scope] || {}).id; id = String(id == null ? '' : id); return sc === 'bavaria' ? id.startsWith('DE2') : sc === 'germany' ? id.startsWith('DE') : sc === 'europe' ? CONTINENT[id.slice(0, 2)] === 'EU' && !['RU', 'BY', 'TR', 'KZ'].includes(id.slice(0, 2)) : true; };   // one rule for the selected area: its land is normal, all other land is phased out in ONE tone, inside or outside the detailed data's box
const geoFill = (n, out) => { const b = out ? [15, 20, 30] : [27, 41, 62]; if (!GEO_SHADE.on || out || !(n > 0)) return b; const t = Math.min(1, Math.log10(1 + n) / 3.2) * 0.8, hi = [62, 122, 172]; return b.map((v, i) => Math.round(v + (hi[i] - v) * t)); };
const geoShapeRgbOld = (s, T) => { if (XP && XP.shade) { const c = XP.shade(s); if (c) return c; } const u = paUnit(s); return u && u.rgb ? printGeoRgb(u.rgb) : (T.glow ? [26, 28, 36] : [226, 228, 234]); };
// the open roles counted in a shape (located roles by point in polygon, from the place file); geomap's own count until the file is in
const geoShapeRgb = (s, T, out) => geoFill(shapeN(s), out);
const shapeN = (s) => { if (!PA.ready) return s.roles || 0; const u = paUnit(s); return u ? u.n : 0; };
// the companies at a place (their catalogue entities)
const placeCos = (k) => { const Lg = lay(); return (Lg.coAt.get(k) || []).map((j) => Lg.ents[j]); };
// a place in the lens: its name, its open roles and the companies located there (the data gives no city per role: a place card, not a role list)
function placeCardHtml(k, e) { const cs = placeCos(k); return `<li class="atlas-item" data-k="${k}" data-id="${e.id}"><div class="t">${esc(e.name)}</div><div class="m">${e.n.toLocaleString()} ${e.n === 1 ? L('open role here', 'offene Stelle hier') : L('open roles here', 'offene Stellen hier')} · ${cs.length} ${L('companies here', 'Firmen hier')}</div>${cs.length ? `<div class="m">${cs.slice(0, 6).map((c) => esc(shortName(c.name))).join(' · ')}${cs.length > 6 ? ` · +${cs.length - 6}` : ''}</div>` : ''}</li>`; }
// the geography's marks for this view: the places always (their counts are all their roles), the companies by the chips and the Where scope
// which branch points the geography shows (toggles, any mix): 'now' where roles are open now, 'past' where the company had roles before, 'file' the locations on file
// (checked addresses, branch coordinates, the company's own places), also where nothing is open. Headquarters are always shown.
const brOk = (e) => !e.kind || st.branches.has(e.kind === 'branch' ? 'now' : e.kind === 'addr' ? 'file' : e.kind);
function prepareGeo(T) { placeRecount(); const Lg = geoLay(), n = Lg.n, cn = new Int32Array(n), cw = new Float32Array(n), cNew = new Uint8Array(n);
  act = Lg.ents.map((e) => e.place || visibleRoles(e).length > 0); vis = Lg.ents.map((e) => e.place || (coFieldsOk(e) && (geoUni() || coScopeOk(e)) && brOk(e)));   // one zoomable map: a level holds its extent's companies, no scope filter
  Lg.ents.forEach((e, k) => { if (!e.place) cn[k] = visibleRoles(e).length; }); fit = null;
  return { Ly: Lg, roles: false, geo: true, T, ink: css('--ink'), paper: css('--panel'), stat: null, fresh: { t: 0, w: 0, m: 0 }, heat: false, cn, cw, cNew, cwMax: 0, lw: linkWeights(Lg) }; }
// the continents of the geography's widest names (ISO country codes)
const CONTINENT = (() => { const R = {}, add = (k, ccs) => ccs.split(' ').forEach((c) => { R[c] = k; });
  add('EU', 'AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA XK');
  add('NA', 'US CA MX GL BM PM GT BZ SV HN NI CR PA CU DO HT JM BS BB TT PR AG DM GD KN LC VC AW CW KY TC VG VI MQ GP');
  add('SA', 'BR AR CL CO PE UY EC VE BO PY GY SR GF FK');
  add('AS', 'CN JP KR KP TW HK MO MN IN PK BD LK NP BT MV AF KZ UZ TM KG TJ AE SA IL QA KW BH OM JO LB TR IR IQ SY YE PS GE AM AZ SG MY TH VN ID PH KH LA MM BN TL');
  add('OC', 'AU NZ PG FJ SB VU NC PF WS TO KI FM MH PW NR TV GU');
  add('AF', 'DZ AO BJ BW BF BI CM CV CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW RE YT EH');
  return R; })();
const CONTINENT_NAME = { EU: ['Europe', 'Europa'], NA: ['North America', 'Nordamerika'], SA: ['South America', 'Südamerika'], AS: ['Asia', 'Asien'], OC: ['Oceania', 'Ozeanien'], AF: ['Africa', 'Afrika'] };
// the level the geography names its areas at: by the width of the view in degrees (the scope's extent over the zoom): continents above 120 (a
// continent fitted in the view is about 95 wide), countries above 25, else the shapes of the level (states, districts)
function geoLevel(Lg) { const S = (GEO && GEO.scopes && GEO.scopes[Lg.sid]) || {}, ex = S.extent || [-180, -60, 180, 80], span = geoUni() ? 360 * geoView().w : (ex[2] - ex[0]) / Math.max(1, st.z.s);
  return span > 120 ? 'continent' : span > 25 ? 'country' : 'shape'; }
// the shape a company lies in, on the true map (the finest one: a district before a state before a country); kept on the entity
function geoShapeOf(Lg, e) { if (e.shp !== undefined) return e.shp; const rank = { district: 0, state: 1, country: 2 }; let best = null;
  for (const s of Lg.shapes) { if (best && ((rank[s.kind] ?? 3) > (rank[best.kind] ?? 3) || ((rank[s.kind] ?? 3) === (rank[best.kind] ?? 3) && s.area >= best.area))) continue;   // an enclave (Bremen) before the state around it
    if (!s.bb) { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const r of s.rings) for (const v of r) { if (v[0] < a) a = v[0]; if (v[0] > c) c = v[0]; if (v[1] < b) b = v[1]; if (v[1] > d) d = v[1]; } s.bb = [a, b, c, d]; }
    if (e.gx < s.bb[0] || e.gx > s.bb[2] || e.gy < s.bb[1] || e.gy > s.bb[3]) continue;
    let inside = false; for (const r of s.rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1]; if ((yi > e.gy) !== (yj > e.gy) && e.gx < (xj - xi) * (e.gy - yi) / (yj - yi) + xi) inside = !inside; }
    if (inside) best = s; }
  return (e.shp = best); }
// a company's colour on the map: its company type (the colour of its type on its card), grey when it has none
const coColBy = () => ($('atlas-cocol') ? $('atlas-cocol').value : 'type');
const weakPos = (e) => e.pos === 'partners' || e.pos === 'lists' || e.pos === 'domain' || e.pos === 'fallback';   // a position placed from evidence, not from the company's own roles or text: dimmed
const srcOf = (e) => { const v = CT && CT.ids && CT.ids[e.slug], q = CT && CT.fields ? CT.fields.indexOf('domain_src') : -1; return v && q >= 0 ? v[q] || '' : ''; };   // declared | roles | lists | empty (company-types.json from the 1 Dec night build)
const NODOM = () => (TK && TK.domain && TK.domain.none) || '#5E6878';   // no domain: the token's neutral grey
const domOf = (e) => { const v = CT && CT.ids && CT.ids[e.slug], d = v && v[3]; return d && TK && TK.domain[d] ? d : ''; };   // the company's domain id when the tokens know it
const coTypeCol = (e) => { if (CT) return coInfo(e.slug, coColBy()).color; const co = coRows[e.slug]; return (co && co[5]) || '#94a3b8'; };
// the legend of the company dots: the company types on the map (most companies first), and what filled, ring and size mean
// the fan of companies on one spot: a sunflower, the biggest (by roles on file) in the middle, the rest in a fixed order (a hash of the slug); unit offsets, scaled in px at paint
const hashStr = (t) => { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; };
function denseFan(Lg) { if (Lg._fan === Lg.ents.length) return; Lg._fan = Lg.ents.length; const by = new Map();
  Lg.ents.forEach((e, k) => { if (e.place) return; const a = by.get(e.spot) || by.set(e.spot, []).get(e.spot); a.push(k); });
  for (const ks of by.values()) { if (ks.length === 1) { const e = Lg.ents[ks[0]]; e.fu = e.fv = 0; continue; }
    ks.sort((p, q) => ((Lg.ents[q].idx || []).length - (Lg.ents[p].idx || []).length) || (hashStr(String(Lg.ents[p].slug || p)) - hashStr(String(Lg.ents[q].slug || q))));
    const ph = hashStr(String(Lg.ents[ks[0]].spot)) * 6.2832; ks.forEach((k, i) => { const e = Lg.ents[k], an = ph + i * 2.39996, d = Math.sqrt(i); e.fu = Math.cos(an) * d; e.fv = Math.sin(an) * d; }); } }
// the legend of the dense view: the domains on the map (the token colours the dots use), companies per domain
function denseLegend(Lg) { const n = new Map(); Lg.ents.forEach((e, k) => { if (e.place || !vis[k]) return; const d = domOf(e) || 'none', g = n.get(d) || { n: 0 }; g.n++; n.set(d, g); });
  const lab = (d) => { const o = DOM.get(d); return d === 'none' ? [pick('Not classified', 'Nicht eingeordnet')] : o ? [pick(o.label.en, o.label.de)] : [d === 'other' ? pick('Other', 'Sonstige') : d]; };   // plain text: esc() would show the markup of L() as letters
  const sw = (c) => `<span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${c};vertical-align:-1px;margin-right:4px"></span>`;
  return `<span class="atlas-legend">${[...n].sort((a, b) => b[1].n - a[1].n).slice(0, 12).map(([d, g]) => `<span style="white-space:nowrap;margin-right:10px">${sw(d === 'none' ? NODOM() : (TK.domain[d] || NODOM()))}${esc(lab(d)[0])}</span>`).join('')}<span style="white-space:nowrap;margin-right:10px">${L('dot size: open roles', 'Punktgröße: offene Stellen')}</span><span style="white-space:nowrap">${sw('#8d95a6')}${L('outside the chosen field', 'außerhalb des gewählten Fachgebiets')}</span></span>`; }
function geoLegend(Lg) { const n = new Map(); Lg.ents.forEach((e, k) => { if (e.place || !vis[k]) return;
  let key, g; if (CT) { const ci = coInfo(e.slug, coColBy()); key = ci.label.en; g = n.get(key) || { c: ci.color, de: ci.label.de, n: 0 }; }
  else { const co = coRows[e.slug]; if (!co || !co[3]) return; key = co[3]; g = n.get(key) || { c: co[5] || '#94a3b8', de: co[4] || co[3], n: 0 }; } g.n++; n.set(key, g); });
  const sw = (c, ring) => `<span style="display:inline-block;width:9px;height:9px;border-radius:50%;${ring ? `border:1.5px solid ${c}` : `background:${c}`};vertical-align:-1px;margin-right:4px"></span>`;
  return `<span class="atlas-legend">${[...n].sort((a, b) => b[1].n - a[1].n).slice(0, 10).map(([en, g]) => `<span style="white-space:nowrap;margin-right:10px">${sw(g.c)}${esc(pick(en, g.de))}</span>`).join('')}`
    + `<span style="white-space:nowrap;margin-right:10px">${sw('currentColor')}${L('open roles (larger: more)', 'offene Stellen (größer: mehr)')}</span><span style="white-space:nowrap">${sw('currentColor', true)}${L('none open now', 'derzeit keine offen')}</span></span>`; }
// the geography's paint: the shapes in their colours (a thin ink outline), the companies as small dots (a linked one with a halo), the places on top
// like the stars, then the names: the shapes' first, the places' after them (in the lens first, then the biggest)
// the zoom relative to the selected scope's whole box (1 = the scope fills the map): the lakes' and small rivers' ranks come in by it
const geoRelZ = () => { try { const sc = cfg.scopes[st.scope], g = sc && GEO.scopes[sc.id], w = geoUni() ? geoView().w : 0; return g && g.box && w ? Math.max(1, (g.box[2] - g.box[0]) / w) : st.z.s; } catch (e) { return st.z.s; } };
// river names (owner 2026-12-03): the larger rivers carry their name in small italic water-coloured type beside the line, along it. The regional zoom (up to 8.5 degrees across) names the big ones, the Munich zoom (2.8 and
// under) also the smaller four. Drawn after the pills are placed, onto the live frame: never over a place label, a company name, a dot or a control; a name that finds no room is left out. German names on the German page.
const RIVER_NAMES = { Donau: [0, 'Danube', 'Donau'], Main: [0, 'Main', 'Main'], Inn: [0, 'Inn', 'Inn'], Isar: [0, 'Isar', 'Isar'], Lech: [0, 'Lech', 'Lech'], Amper: [1, 'Amper', 'Amper'], Loisach: [1, 'Loisach', 'Loisach'], 'Würm': [1, 'Würm', 'Würm'], Mangfall: [1, 'Mangfall', 'Mangfall'] };
function riverNames() {
  if (st.mode !== 'geo' || geo.morph || !GEO || !geoUni() || iact) return;
  const Lg = geoLay(), deg = geoDeg(), tier = deg <= 2.8 ? 1 : deg <= 8.5 ? 0 : -1; if (tier < 0 || !Lg.rnames || !Lg.rnames.size) return;
  const phone = W < 600, fs = phone ? 9.5 : 10.5, cr0 = cv.getBoundingClientRect(), fx0 = W / Math.max(1, cr0.width), boxes = [[W - 56, 0, W, 190]];
  stage.querySelectorAll('.gp-lb, .gp-reg, .gp-pill, .gp-pin, .atlas-zoom, .gp-card, .atlas-banner').forEach((el) => { if (el.hidden) return; const r = el.getBoundingClientRect(); if (r.width < 2) return; boxes.push([(r.left - cr0.left) * fx0 - 3, (r.top - cr0.top) * fx0 - 3, (r.right - cr0.left) * fx0 + 3, (r.bottom - cr0.top) * fx0 + 3]); });
  for (const q of geo.nameBoxes || []) boxes.push(q);
  for (const d of geo.dotsNow || []) if (d[2] > 2.5) boxes.push([d[0] - d[2], d[1] - d[2], d[0] + d[2], d[1] + d[2]]);
  g.save(); g.font = "italic 500 10.5px 'Hanken Grotesk', system-ui, sans-serif";
  for (const n of Lg.lname || []) { const w = g.measureText(n.t).width; boxes.push([n.x - w / 2 - 3, n.y - 9, n.x + w / 2 + 3, n.y + 9]); }
  g.font = `italic 500 ${fs}px 'Hanken Grotesk', system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round'; g.lineWidth = 3; g.strokeStyle = 'rgba(5,6,12,.9)'; g.fillStyle = 'rgb(150,190,230)';
  const hit = (b) => b[0] < 4 || b[1] < 4 || b[2] > W - 4 || b[3] > H - 4 || boxes.some((q) => b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]);
  for (const [name, [lv, en, de]] of Object.entries(RIVER_NAMES)) { if (lv > tier) continue; const lines = Lg.rnames.get(name); if (!lines) continue;
    const text = isDe() ? de : en, tw = g.measureText(text).width, hw = tw / 2 + 2, hh = fs / 2 + 2; let done = false;
    const cands = [];
    for (const q of lines) { const n = q.length / 2, cum = [0]; for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(q[2 * i] - q[2 * i - 2], q[2 * i + 1] - q[2 * i - 1])); const L = cum[n - 1]; if (L < tw * 1.15) continue;
      const at = (s) => { let i = 1; while (i < n - 1 && cum[i] < s) i++; const f = (s - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]); return [q[2 * i - 2] + (q[2 * i] - q[2 * i - 2]) * f, q[2 * i - 1] + (q[2 * i + 1] - q[2 * i - 1]) * f]; };
      for (let s = tw * 0.6; s <= L - tw * 0.6; s += Math.max(12, tw * 0.35)) { const a = at(s - tw / 2), b = at(s + tw / 2), m = at(s); if (a[0] < 0 || b[0] < 0 || a[1] < 0 || b[1] < 0 || a[0] > W || b[0] > W || a[1] > H || b[1] > H) continue; cands.push({ m, a, b, d: Math.hypot(m[0] - W / 2, m[1] - H / 2) }); } }
    cands.sort((p1, p2) => p1.d - p2.d);
    for (const c of cands) { let ang = Math.atan2(c.b[1] - c.a[1], c.b[0] - c.a[0]); if (ang > Math.PI / 2) ang -= Math.PI; else if (ang < -Math.PI / 2) ang += Math.PI; if (Math.abs(ang) > 1.3) continue;   // text more than 75 degrees off the horizontal is not drawn
      for (const side of [-1, 1]) { const off = fs * 0.5 + 4, cx = c.m[0] - Math.sin(ang) * off * side, cy = c.m[1] + Math.cos(ang) * off * side, ex = Math.abs(Math.cos(ang)) * hw + Math.abs(Math.sin(ang)) * hh, ey = Math.abs(Math.sin(ang)) * hw + Math.abs(Math.cos(ang)) * hh, b = [cx - ex, cy - ey, cx + ex, cy + ey];
        if (hit(b)) continue; boxes.push(b); g.save(); g.translate(cx, cy); g.rotate(ang); g.globalAlpha = 0.95; g.strokeText(text, 0, 0); g.fillText(text, 0, 0); g.restore(); done = true; break; }
      if (done) break; } }
  g.restore();
}
function paintGeo(ctx, P, o) {
  NEON.n = 0;
  const { Ly: Lg, T, ink, paper, lw, cn } = P, screen = o.screen, many = o.names === 'many', light = !!o.noLabels, ts = screen ? fsk() : (o.ts || 1), zf = Math.min(2.5, Math.sqrt(st.z.s)), ks = Math.max(1, W * H / (900 * 640)), zoomed = st.z.s >= 2.2;
  const bg = T.bg || paper, halo = T.halo || paper, inBox = (X, Y) => X >= -5 && Y >= -5 && X <= W + 5 && Y <= H + 5;
  ctx.globalCompositeOperation = 'source-over';
  if (screen && !T.bg && !T.multiply) ctx.clearRect(0, 0, W, H); else { ctx.globalAlpha = 1; ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H); }
  geoPaths(Lg);
  // one zoomable map: on the true map the coarser levels lie under the level drawn (they meet, one projection), so outside its box the map goes
  // on; a level that was just left fades out under the new one (360 ms)
  const deg = geoDeg(), zc = paZoom(deg), Acfg = PA.ready ? PA.M.PlaceA.cfg : { clusterFrom: 7.5, clusterFull: 8.5, areaFloor: 0.22 }, trueMap = geoUni() && geo.t < 0.02;
  if (deg < PA_DETAIL_DEG) placeDetail();
  if (deg < NE_DEG) neWant();
  if (PA.ready) for (const s of Lg.shapes) s.roles = shapeN(s);   // the counts of the place file (the cartogram keeps geomap's)
  // the areas fade to PlaceA's floor as the clusters take over (MapLibre zoom 7.5 to 8.5 on this canvas); clusters only on the true map
  const clOn = !PILLS.on && geoLook() === 'areas' && PA.ready && trueMap && zc >= Acfg.clusterFrom, clW = clOn ? Math.max(0, Math.min(1, (zc - Acfg.clusterFrom) / (Acfg.clusterFull - Acfg.clusterFrom))) : 0, areaA = clOn ? Acfg.areaFloor + (1 - Acfg.areaFloor) * paSm(Acfg.clusterFull - zc) : 1;
  const look = geoLook(), coMode = look === 'co' && geoUni(), bothMode = look === 'both' && geoUni(), denseMode = geo.view === 'dense' && geoUni();
  const A0 = (T.glow ? 0.82 : 1) * areaA * (coMode ? 0.4 : bothMode ? 0.8 : denseMode ? 0.75 : 1), fade = geo.fade && geoUni() ? Math.min(1, (performance.now() - geo.fade.t0) / 360) : 1, wOf = (sid) => GEO.scopes[sid].box[2] - GEO.scopes[sid].box[0];
  const vw = geoUni() ? geoView() : null, covers = !!(vw && Lg.box && vw.x - vw.w / 2 >= Lg.box[0] && vw.x + vw.w / 2 <= Lg.box[2] && vw.y - vw.w * H / W / 2 >= Lg.box[1] && vw.y + vw.w * H / W / 2 <= Lg.box[3]);
  const below = !geoUni() || covers ? [] : geo.t < 0.02 ? geoLevels().filter((sid) => sid !== Lg.sid && geo.data.has(sid) && (!Lg.box || wOf(sid) > Lg.box[2] - Lg.box[0])).reverse() : [];   // none when the level covers the view
  if (geoUni() && geo.fade && geo.fade.from !== Lg.sid && geo.data.has(geo.fade.from) && !below.includes(geo.fade.from)) below.push(geo.fade.from);
  // the counties fade in under about 11 degrees (as PlaceA): Germany's from the scope files (they follow the cartogram), the others' (and Singapore's
  // planning areas) from the place module, on the true map only; a country drawn by the module's counties fades out under them
  const ca = PA.detail ? paSm((PA_DETAIL_DEG - deg) / 3) : 0, grey = T.glow ? [26, 28, 36] : [226, 228, 234];
  const deHere = Lg.counties.length > 0 || Lg.shapes.some((s) => s.kind === 'district');
  const modCo = ca > 0 && trueMap ? PA.M.GEO.counties.filter((c) => c.cc !== 'DE' || !deHere) : [], coCC = new Set(modCo.map((c) => c.cc));
  // the Natural Earth detail under NE_DEG (true map only): a country's finer outline, and its admin-1 regions fading in over it (out again under its counties)
  const neOn = PA.ready && trueMap && deg < NE_DEG && PA.ne.size > 0, ra = neOn ? paSm((NE_DEG - deg) / 4) : 0;
  const modRg = ra > 0 ? (PA.M.GEO.regions || []).filter((r) => PA.ne.has(r.cc)) : [], rgCC = new Set(modRg.map((r) => r.cc)), rgA = (cc) => ra * (coCC.has(cc) ? 1 - ca : 1);
  // the module's paths (world Mercator x U) on screen: x' = k x + e, y' = k y + f
  const MT = (() => { if (!PA.ready) return null; const F = geoFrame(); return { k: F.p * st.z.s / PA.M.GEO.U, e: (0.5 - F.mx * F.p / BW - st.z.cx) * st.z.s * BW + W / 2, f: (0.5 - F.my * F.p / BH - st.z.cy) * st.z.s * BH + H / 2 }; })();
  const useMod = !!MT && trueMap && PA.detail && deg < PA_DETAIL_DEG, modOut = !['worldwide', 'europe'].includes((cfg.scopes[st.scope] || {}).id);   // other countries' module areas lie outside a Bavaria or Germany scope
  const shapesOf = (L, a, cut = false, outside = false) => { const sh = cut ? L.shapes.filter((s) => !s.edge) : L.shapes; ctx.globalCompositeOperation = T.multiply ? 'multiply' : 'source-over';
    // the module's finer outline of a country: GISCO 1:1M (countries_hires) under the county zoom, else the Natural Earth one under NE_DEG
    const modPath = (s) => { if (s.kind !== 'country' || !MT || !trueMap) return null; const u = PA.n.get('country:' + s.id); if (!u) return null; if (useMod && PA.hires.has(s.id)) return u.path; return neOn && PA.ne.has(s.id) && u.nePath ? u.nePath : null; };
    const cA = (s) => (s.kind !== 'country' ? 1 : coCC.has(s.id) ? 1 - Math.max(ca, rgCC.has(s.id) ? ra : 0) : rgCC.has(s.id) ? 1 - ra : 1);
    for (const s of sh) { const o2 = !geoInScope(s.id); if (o2 && !outside && below.length) continue; const c = geoShapeRgb(s, T, o2), m = modPath(s);   // the tone follows the land; the current level draws only its selected land when a coarser level lies under it: no box where its data ends
      ctx.globalAlpha = Math.min(1, a / A0) * cA(s); ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;   // every level's land is opaque in its one tone: stacking looks like one level
      if (m) { ctx.save(); ctx.transform(MT.k, 0, 0, MT.k, MT.e, MT.f); ctx.fill(m, 'evenodd'); ctx.restore(); } else if (s.path) ctx.fill(s.path, 'evenodd'); }
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 0.35 * a / A0 * areaA * (outside ? 0.45 : 1); ctx.strokeStyle = ink; ctx.lineWidth = 0.6;
    for (const s of sh) { if (s.edge || (!outside && below.length && !geoInScope(s.id))) continue; const m = modPath(s); if (m) { ctx.save(); ctx.transform(MT.k, 0, 0, MT.k, MT.e, MT.f); ctx.lineWidth = 0.6 / MT.k; ctx.stroke(m); ctx.restore(); } else if (s.path) ctx.stroke(s.path); }
  };   // the key areas (the data's key mark, if any): about 1.5 x the line, a little brighter, no glow; the district lines outside the selected area are not drawn (no detail ends at the box edge)
  const countiesOf = (L, a, outside = false) => { if (!(ca > 0) || !L.counties.length) return;
    for (const c of L.counties) { const o2 = !geoInScope(c.id); const u = paUnit(c), col = geoFill(u ? u.n : 0, o2); ctx.globalAlpha = Math.min(1, a / A0) * ca; ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`; ctx.fill(c.path, 'evenodd'); }
    ctx.globalAlpha = 0.35 * a / A0 * areaA * ca * (outside ? 0.45 : 1); ctx.strokeStyle = ink; ctx.lineWidth = 0.5; for (const c of L.counties) { if (!outside && !geoInScope(c.id)) continue; ctx.stroke(c.path); }
  };
  for (const sid of below) { const Lc = geoLayer(sid); geoSync(Lc); geoPaths(Lc); const a = sid === (geo.fade && geo.fade.from) && geo.t >= 0.02 ? A0 * (1 - fade) : A0; shapesOf(Lc, a, false, true); countiesOf(Lc, a, true); }
  shapesOf(Lg, A0 * fade, below.length > 0 && geo.t < 0.02);
  const scId = (cfg.scopes[st.scope] || {}).id, deeper = !!(scId && scId !== Lg.sid && GEO.scopes[scId] && GEO.scopes[scId].box && Lg.box && GEO.scopes[scId].box[2] - GEO.scopes[scId].box[0] > Lg.box[2] - Lg.box[0]);   // the view is on a deeper level than the selected area: its neighbour counties (cut at its box) stay undrawn, so no straight cut edge shows
  if (!deeper) countiesOf(Lg, A0 * fade);
  if (modRg.length && !modOut) { const { k, e, f } = MT, vis0 = (c) => !(c.bb[2] * k + e < -10 || c.bb[0] * k + e > W + 10 || c.bb[3] * k + f < -10 || c.bb[1] * k + f > H + 10); ctx.save(); ctx.transform(k, 0, 0, k, e, f);
    for (const r of modRg) { const al = rgA(r.cc); if (!(al > 0) || !vis0(r)) continue; const col = geoFill(0, modOut); ctx.globalAlpha = A0 * fade * al; ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`; ctx.fill(r.path, 'evenodd');
      ctx.globalAlpha = 0.4 * fade * al * areaA; ctx.strokeStyle = ink; ctx.lineWidth = 0.5 / k; ctx.stroke(r.path); }
    ctx.restore(); }
  if (modCo.length && !modOut) { const { k, e, f } = MT;   // other countries' detail is not drawn outside a Bavaria or Germany scope: the one phased-out tone of the level below shows, no box where detail ends
    const vis0 = (c) => !(c.bb[2] * k + e < -10 || c.bb[0] * k + e > W + 10 || c.bb[3] * k + f < -10 || c.bb[1] * k + f > H + 10); ctx.save(); ctx.transform(k, 0, 0, k, e, f);
    for (const c of modCo) { if (!vis0(c)) continue; const col = geoFill(0, modOut); ctx.globalAlpha = A0 * fade * ca; ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`; ctx.fill(c.path, 'evenodd'); ctx.globalAlpha = 0.35 * fade * ca * areaA; ctx.strokeStyle = ink; ctx.lineWidth = 0.5 / k; ctx.stroke(c.path); }
    ctx.restore(); }
  const drawWater = () => {   // the lakes and rivers: defined here, painted after the glow image (below the circles, the dots and the names), so the glow image never covers them
  // the lakes (data with a lakes key): a dark water tone a little lighter than the land, a thin lighter shoreline; the glow and dots are drawn over them
  if (Lg.lpath && Lg.lakes && Lg.lakes.length && (!XP || XP.rivers)) { const ez2 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); }, zz = geoRelZ(), ba = [1, ez2((zz - 1.2) / 0.5), ez2((zz - 2.6) / 0.6)];
    for (let b = 0; b < 3; b++) { if (ba[b] <= 0.02) continue; ctx.globalAlpha = 0.92 * fade * ba[b]; ctx.fillStyle = 'rgb(28,70,118)'; ctx.fill(Lg.lpath[b], 'evenodd'); ctx.globalAlpha = 0.85 * fade * ba[b]; ctx.strokeStyle = 'rgb(112,166,222)'; ctx.lineWidth = 1; ctx.lineJoin = 'round'; ctx.stroke(Lg.lpath[b]); }
    if (zz >= 1.5 && Lg.lname.length) { ctx.save(); ctx.font = "italic 500 10.5px 'Hanken Grotesk', system-ui, sans-serif"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(5,6,12,.9)'; ctx.fillStyle = 'rgb(150,190,230)'; ctx.globalAlpha = ez2((zz - 1.5) / 0.6);
      for (const n of Lg.lname) { if (n.x < 10 || n.y < 10 || n.x > W - 10 || n.y > H - 10) continue; ctx.strokeText(n.t, n.x, n.y); ctx.fillText(n.t, n.x, n.y); } ctx.restore(); } }
  // the rivers: thin clear lines of a calm blue in constant screen pixels (big ones about 1.8, small ones about 1); the small ranks fade in with the zoom
  if (Lg.rpath && (!XP || XP.rivers)) { const ez2 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); }, zz = geoRelZ(), ba = [1, 1, ez2((zz - 1.2) / 0.5), ez2((zz - 2.2) / 0.6)], wd = [1.8, 1.2, 1, 0.9], kx = XP ? 0.6 : 1;
    ctx.strokeStyle = T.glow ? 'rgb(76,138,212)' : 'rgb(30,95,190)'; ctx.lineJoin = 'round'; ctx.lineCap = 'round';   // outside the selected area (the phased-out land) a third of the strength
    const rv = (m) => { for (let b = 3; b >= 0; b--) { if (!(ba[b] > 0.02)) continue; ctx.globalAlpha = 0.92 * fade * (XP ? 0.35 : 1) * ba[b] * m; ctx.lineWidth = wd[b] * kx; ctx.stroke(Lg.rpath[b]); } };
    if (Lg.inPath && Lg.inPath.sc !== st.scope) Lg.inPath = null;
    if (!Lg.inPath) { const ip = new Path2D(); let any = false, all = true; for (const s of Lg.shapes) { if (s.edge || !s.path) continue; if (geoInScope(s.id)) { ip.addPath(s.path); any = true; } else all = false; } if (!any) for (const c of Lg.counties) { if (!c.path) continue; if (geoInScope(c.id)) { ip.addPath(c.path); any = true; } else all = false; } Lg.inPath = { p: ip, any, all, sc: st.scope }; }
    const ipp = Lg.inPath; if (ipp.all) rv(1); else if (!ipp.any) rv(0.33); else { ctx.save(); const cp = new Path2D(); cp.rect(-1e5, -1e5, 2e5, 2e5); cp.addPath(ipp.p); ctx.clip(cp, 'evenodd'); rv(0.33); ctx.restore(); ctx.save(); ctx.clip(ipp.p, 'evenodd'); rv(1); ctx.restore(); } }
  };
  // the companies: the colour is the kind of employer (its company type, as on its card); a filled dot has open roles in the filter (larger with
  // more of them), a ring has none. One path per colour, kind and size; filled dots on top, a dark rim so they stand out on any area. The
  // linked ones (lw > 0) get a halo; the rest of a link (lw 0) is dimmed to a quarter
  const dots = new Map(), linked = [], zd = Math.min(1.4, 0.85 + 0.12 * Math.log2(Math.max(1, st.z.s))); let nCo = 0;
  // PLACES, not stacks (owner 2026-11-14: "the diagonal stacks look weird ... points that are actually parsable"). While zoomed out, companies on one
  // spot, or within 7 px of each other on screen, are ONE place point: size by its open roles on a capped square-root scale, a soft glow (as the
  // role galaxy's supernovas), its count once it is big enough; hover names the place, the count and the top companies; a click zooms in. At city
  // level (a view narrower than about 2 degrees) a place splits into its companies: each at a seeded angle and distance from the site (a hash of
  // the company, never a spiral or a lattice), pushed apart a few rounds so no two dots touch.
  const neonQ = [], stacks = new Map(), piles = []; geo.dotsNow = []; const viewKs = [], coTop = [];   // coTop: the candidates for a name (a single company, or the biggest of a group)
  const inArea = (e) => { const sh = geoShapeOf(Lg, e); if (sh) return geoInScope(sh.id); if (e.cc) { const sc = (cfg.scopes[st.scope] || {}).id; return sc === 'bavaria' ? e.cc === 'DE' : geoInScope(String(e.cc)); } return coScopeOk(e); };   // inside the selected area (its own land), else phased out
  const tierR = (n) => (n >= 20 ? 3.8 : n >= 5 ? 3.0 : n >= 1 ? 2.3 : 1.6) * Math.min(1.25, zd), grpR = (n) => (n >= 4 ? Math.min(16, 3.5 + 1.6 * Math.sqrt(n)) : n === 3 ? 5.0 : 4.4);   // one dot family: three tiers by open roles; a group of 2 or 3 is a slightly larger dot, a bigger group holds its count   // the company dots of this paint (x, y, r): the pills module keeps its state names clear of them
  // Both: the district shading takes the deck's dark-blue density scale (the hue of the scale, the lightness of the shading, so the density still reads), so the neon circles
  // on top read; the country hues stay faintly behind (the 'color' blend keeps the shading's own lightness only)
  if (bothMode && TK && TK.district_scale) { ctx.save(); { const inP = new Path2D(); let nIn = 0; for (const sh of Lg.shapes) if (sh.path && geoInScope(sh.id) && sh.kind !== 'country') { inP.addPath(sh.path); nIn++; } if (nIn) ctx.clip(inP); }   // the district wash only on the selected land; everything else keeps the one opaque phased-out tone
    ctx.globalCompositeOperation = 'color'; ctx.globalAlpha = 0.92; ctx.fillStyle = TK.district_scale[4]; ctx.fillRect(0, 0, W, H); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 0.6; ctx.fillStyle = TK.color.bg; ctx.fillRect(0, 0, W, H); ctx.restore(); }
  // the focus is the selected place (Where): outside it the shading is dimmed to the token's context opacity, and the focus gets a crisp outline with a faint outer glow (deck slide 3)
  if ((bothMode || look === 'areas') && geoUni() && TK && TK.focus && TK.context && (cfg.scopes[st.scope] || {}).id !== 'worldwide') {   // the focus and context apply to the areas look at the wider zooms too (Germany, Europe)
    const sc = (cfg.scopes[st.scope] || {}).id, inFocus = (sh) => { const id = String(sh.id); return sc === 'bavaria' ? id.startsWith('DE2') : sc === 'germany' ? id.startsWith('DE') : sc === 'europe' ? CONTINENT[id.slice(0, 2)] === 'EU' && !['RU', 'BY', 'TR', 'KZ'].includes(id.slice(0, 2)) : true; };   // Europe's focus leaves out Russia and Belarus (their box edge is a straight line in the data)
    const mem = Lg.shapes.filter((sh) => sh.path && inFocus(sh) && !sh.edge), oth = Lg.shapes.filter((sh) => sh.path && !inFocus(sh));
    if (mem.length && oth.length) {
      // context: desaturated (the token), then darkened to its opacity
      // the district borders inside the focus: the bright lines the shading was drawn with are covered, then redrawn thin and faint (about a quarter of the outline's brightness, no glow)
      ctx.save(); ctx.lineJoin = 'round'; ctx.strokeStyle = TK.color.bg; ctx.globalAlpha = 0.8; ctx.lineWidth = 2.4; for (const sh of mem) ctx.stroke(sh.path);
      ctx.strokeStyle = TK.focus.outline_color; ctx.globalAlpha = 0.22; ctx.lineWidth = 0.7; for (const sh of mem) ctx.stroke(sh.path); ctx.restore();
      const tc = document.createElement('canvas'); tc.width = ctx.canvas.width; tc.height = ctx.canvas.height; const t2 = tc.getContext('2d'); t2.setTransform(ctx.canvas.width / W, 0, 0, ctx.canvas.height / H, 0, 0);
      t2.strokeStyle = TK.focus.outline_color; t2.lineWidth = TK.focus.outline_px * 2; t2.lineJoin = 'round'; for (const sh of mem) t2.stroke(sh.path);
      t2.globalCompositeOperation = 'destination-out'; for (const sh of mem) t2.fill(sh.path);   // only the outer half of the stroke is left: the outline of the whole focus
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.shadowColor = TK.focus.glow_color; ctx.shadowBlur = TK.focus.glow_px * (ctx.canvas.width / W); ctx.globalAlpha = 1; ctx.drawImage(tc, 0, 0); ctx.shadowBlur = 0; ctx.drawImage(tc, 0, 0); ctx.restore();
    } }
  // place map A: below the cluster zoom no company dots (areas, names and figures only; the linked ones keep their halo); from the cluster zoom the
  // clusters of located roles, and a company's dot where no cluster covers it (from zoom 12 every site), as before
  const clusters = clOn ? paClusters(zc) : [], one = (p) => !p.properties.cluster;   // up to zoom 11 every group of two or more roles is a cluster (one site included, as MapLibre's); beyond, the companies' dots
  const cRad = (n) => (n < 3 ? 9 : n < 10 ? 12 : n < 30 ? 15 : n < 100 ? 19 : n < 300 ? 24 : n < 1000 ? 30 : 36);
  PA.circles = clusters.filter((p) => !one(p)).map((p) => { const lon = p.geometry.coordinates[0], la = p.geometry.coordinates[1], r0 = la * Math.PI / 180, [X, Y] = paXY((lon + 180) / 360, (1 - Math.log(Math.tan(r0) + 1 / Math.cos(r0)) / Math.PI) / 2); return { x: X, y: Y, r: cRad(p.properties.point_count), n: p.properties.point_count }; });
    const dotsOn = !PA.ready || !geoUni() || clOn || coMode || bothMode, covered = (X0, Y0) => PA.circles.some((c) => (c.x - X0) ** 2 + (c.y - Y0) ** 2 <= (c.r + 2) ** 2);
  Lg.ents.forEach((e, k) => { e.ox = e.oy = 0; e.grp = null; e.noHit = false; if (e.place || !vis[k] || denseMode) return;   // the dense view draws its own dots (below), also before the place data is in: never the count circles const X0 = sx(e.x), Y0 = sy(e.y); if (!inBox(X0, Y0)) return;
    const linkedK = lw && lw[k] > 0; if (!linkedK && (!dotsOn || (clOn && covered(X0, Y0)))) { e.noHit = true; return; } nCo++; viewKs.push(k);
    const key = dotsOn ? e.spot || k : k; let g = stacks.get(key); if (!g) stacks.set(key, g = []); g.push(k); });
  // the areas look at the country and continent scope: the top companies of the focus as individual neon circles on top of the hubs (which stay as the quiet sum of their parts):
  // about 50 at Germany, 30 at Europe, by open roles; coincident sites spread on a sunflower
  const topLabels = [], scopeId = (cfg.scopes[st.scope] || {}).id;
  if (geo.view === 'both' && TK && look === 'areas' && geoUni() && (scopeId === 'germany' || scopeId === 'europe')) {
    const N = scopeId === 'germany' ? 50 : 30, cand = [];
    Lg.ents.forEach((e, k) => { if (e.place || !vis[k] || !(cn[k] > 0) || !domOf(e) || !coScopeOk(e)) return; const X0 = sx(e.x), Y0 = sy(e.y); if (inBox(X0, Y0)) cand.push([k, X0, Y0]); });
    cand.sort((a, b) => cn[b[0]] - cn[a[0]]); const sp = new Map();
    cand.slice(0, N).forEach(([k, X0, Y0], i) => { const key = Math.round(X0 / 6) + ':' + Math.round(Y0 / 6), n = sp.get(key) || 0; sp.set(key, n + 1); const an = n * 2.39996, d = 5 * Math.sqrt(n);
      const X = X0 + Math.cos(an) * d, Y = Y0 + Math.sin(an) * d; neonQ.push([k, X, Y]); geo.dotsNow.push([X, Y, tierR(cn[k]) + 1]); coTop.push({ k, x: X, y: Y, n: cn[k], r: tierR(cn[k]), one: true }); }); }
  const viewDeg = geoUni() ? 360 * geoView().w : 360 / Math.max(1, st.z.s), SPLIT = viewDeg < (bothMode ? 8 : 2.2);   // Both: every company is its own circle from the Bavaria zoom (a view up to 8 degrees wide), not a count bubble
  const hh = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; };
  const G0 = [...stacks.values()].map((ks) => { const e = Lg.ents[ks[0]]; return { x: sx(e.x), y: sy(e.y), ks }; }).sort((p, q) => q.ks.length - p.ks.length);
  // spots closer than MG px are one group (7 px; the companies view 12 px, so overlapping dots become one sized circle with their number); a grid of
  // MG-px cells keeps it linear (thousands of companies)
  const grps = [], MG = coMode || bothMode ? 12 : 7; if (SPLIT || !dotsOn) grps.push(...G0); else { const cell = new Map(), ck = (x, y) => Math.floor(x / MG) + ',' + Math.floor(y / MG);
    for (const g of G0) { let m = null; const cx0 = Math.floor(g.x / MG), cy0 = Math.floor(g.y / MG);
      for (let dx = -1; dx <= 1 && !m; dx++) for (let dy = -1; dy <= 1 && !m; dy++) for (const q of cell.get((cx0 + dx) + ',' + (cy0 + dy)) || []) if (Math.abs(q.x - g.x) < MG && Math.abs(q.y - g.y) < MG) { m = q; break; }
      if (m) m.ks.push(...g.ks); else { const q = { x: g.x, y: g.y, ks: [...g.ks] }; grps.push(q); const k2 = ck(g.x, g.y); (cell.get(k2) || cell.set(k2, []).get(k2)).push(q); } } }
  const plOf = new Map(); Lg.coAt.forEach((arr, pi) => arr.forEach((j) => plOf.set(j, pi)));
  const novas = [], logoCand = [];   // logoCand: the companies with open roles drawn as their own dot (from a view under about 2 degrees wide): the larger ones get their logo (placeLogos)
  geo.viewKs = viewKs; geo.viewLy = Lg;
  const dotAt = (k, X0, Y0) => { const e = Lg.ents[k], on = cn[k] > 0, r = (coMode || bothMode) ? tierR(cn[k]) : Math.round((on ? 2.3 + 0.75 * Math.sqrt(Math.min(cn[k], 100)) : 2.1) * zd * 2) / 2; geo.dotsNow.push([X0, Y0, r + 1]); if ((coMode || bothMode) && on) coTop.push({ k, x: X0, y: Y0, n: cn[k], r, one: true });
    const w = lw ? lw[k] : -1; if (w > 0) { linked.push(k); return; }
    if ((coMode || bothMode) && viewDeg < 2.2 && on) logoCand.push({ k, x: X0, y: Y0, n: cn[k] });
    if (bothMode) { neonQ.push([k, X0, Y0]); return; }   // Both: the same dot with a faint small halo (drawn with the other circles)
    const col = coTypeCol(e), al = (on ? 0.95 : 0.75) * (w === 0 ? 0.3 : 1) * (coMode && !inArea(e) ? 0.33 : 1), key = col + '|' + on + '|' + r + '|' + al;
    let b = dots.get(key); if (!b) dots.set(key, b = { col, on, a: al, r, p: new Path2D() }); b.p.moveTo(X0 + r, Y0); b.p.arc(X0, Y0, r, 0, 7); };
  for (const G of grps) {
    G.ks.sort((p, q) => (cn[q] || 0) - (cn[p] || 0));   // the one with most open roles first (the centre)
    if (G.ks.length === 1) { const k = G.ks[0], e = Lg.ents[k]; dotAt(k, sx(e.x), sy(e.y)); continue; }
    if (!SPLIT) { const pi = plOf.get(G.ks[0]); G.tot = G.ks.reduce((t, k) => t + (cn[k] || 0), 0); G.name = pi !== undefined ? Lg.ents[pi].name : '';
      G.ks.forEach((k, i) => { const e = Lg.ents[k]; e.ox = G.x - sx(e.x); e.oy = G.y - sy(e.y); e.grp = G; e.noHit = i > 0; });
      if (coMode || bothMode) coTop.push({ k: G.ks[0], x: G.x, y: G.y, n: cn[G.ks[0]] || 0, r: grpR(G.ks.length), one: false });
      novas.push(G); continue; }
    const P = G.ks.map((k, i) => { if (!i) return [0, 0]; const s = Lg.ents[k].slug || String(k), an = hh(s) * 6.2832, d = 2.6 * zd * (2.2 + 2.0 * Math.sqrt(i)) * (0.8 + 0.4 * hh(s + '|r')); return [Math.cos(an) * d, Math.sin(an) * d]; });
    // spread the overlapping dots of a spot until no two touch (their own radii and a gap), so a dense cluster such as Munich shows every company as its own dot
    const rr = G.ks.map((k) => (cn[k] > 0 ? 2.3 + 0.75 * Math.sqrt(Math.min(cn[k], 100)) : 2.1) * zd);
    for (let it = 0; it < 30; it++) for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) { const dx = P[j][0] - P[i][0], dy = P[j][1] - P[i][1], d = Math.hypot(dx, dy) || 0.01, want = rr[i] + rr[j] + 2.5;
      if (d < want) { const m = (want - d) / 2; if (i) { P[i][0] -= dx / d * m; P[i][1] -= dy / d * m; } P[j][0] += dx / d * m * (i ? 1 : 2); P[j][1] += dy / d * m * (i ? 1 : 2); } }
    G.ks.forEach((k, i) => { const e = Lg.ents[k]; e.ox = P[i][0]; e.oy = P[i][1]; dotAt(k, sx(e.x) + e.ox, sy(e.y) + e.oy); }); }
  if (location.search.indexOf('fxlog') >= 0 && neonQ.length) { const miss = neonQ.filter(([k]) => !domOf(Lg.ents[k])).map(([k]) => Lg.ents[k].slug + '|' + (CT && CT.ids ? (CT.ids[Lg.ents[k].slug] ? 'inCT' : 'noCT') : 'CTnull')); console.warn('geo neon ' + neonQ.length + ' circles, ' + (neonQ.length - miss.length) + ' with a domain; misses ' + miss.slice(0, 12).join(', ')); }
  if (false && FX && TK && neonQ.length) {   // (off: the glow image) the glow of the circles accumulates per domain and keeps its hue (atlas-fx.js, as the deck), so a dense city reads many-coloured, not white
    const dk = Object.keys(TK.domain).filter((k) => k !== 'none'), cols = dk.map((k) => TK.domain[k]), pts = [];
    for (const [k, X0, Y0] of neonQ) { const e = Lg.ents[k], dm = domOf(e); if (!dm) continue; pts.push({ x: X0, y: Y0, d: dk.indexOf(dm), w: Math.max(0.6, cn[k] || 0) * (srcOf(e) === 'lists' ? 0.5 : 1) * (coScopeOk(e) ? 1 : 0.25), e: 1 }); }
    if (pts.length) { const gk = ['g2', W, H, st.z.s.toFixed(3), st.z.cx.toFixed(4), st.z.cy.toFixed(4), pts.length, Math.round(pts.reduce((t, q) => t + q.x + q.y, 0))].join('|');
      if (fxGeo.key !== gk) { const GF = { ...TK.field, sigma_px: 7, sigma_min: 0.85, sigma_max: 1.5, sigma_size_exp: 0.35, glow_alpha: 0.42, tone_k: 0.9, mix_power: 3 }, fd = FX.field(W, H, pts, cols, GF, W / 1180), res = FX.paint(fd, cols, GF, null, null), sm = document.createElement('canvas'); sm.width = res.w; sm.height = res.h; sm.getContext('2d').putImageData(new ImageData(res.rgba, res.w, res.h), 0, 0); fxGeo.key = gk; fxGeo.img = sm; }
      ctx.save(); ctx.globalAlpha = 1; ctx.imageSmoothingEnabled = true; ctx.drawImage(fxGeo.img, 0, 0, W, H); ctx.restore(); } }
  // the key areas (the data's key mark: a city, a county): about 1.5 x the district line, a little brighter, no glow; drawn after the glow image so it stays clear
  { const kw = 0.6 * 1.5; ctx.save(); ctx.globalCompositeOperation = 'source-over'; ctx.strokeStyle = ink; ctx.lineJoin = 'round'; ctx.lineWidth = kw; ctx.globalAlpha = 0.8 * fade * Math.max(areaA, 0.6);
    for (const s of Lg.shapes) { if (s.key && s.path && !s.edge && geoInScope(s.id)) ctx.stroke(s.path); }
    if (ca > 0) { ctx.globalAlpha *= ca; for (const c of Lg.counties) { if (c.key && c.path && geoInScope(c.id)) ctx.stroke(c.path); } } ctx.restore(); }
  drawWater();
  // THE DENSE VIEW (owner 2026-12-03): the multitude and the bunching at every zoom. EVERY company with a place is a dot, always (no thinning, no merging
  // into count discs), in the saturated domain colour of the design tokens (the same at every zoom), sized by its open roles on a gentle square-root
  // scale with a small minimum. Companies on one spot fan out on a fixed sunflower (the same offsets at every paint, a city reads as a dense cluster).
  // A field filter dims, never hides: the other companies stay as faint grey dots under the matching ones.
  if (denseMode && TK) {
    denseFan(Lg); const sp = 3.1 * zd, dimB = new Map(), offB = new Map(), onB = new Map(), cand = [];
    const addTo = (m, col, r, al, X, Y) => { const rb = Math.round(r * 2) / 2, key = col + '|' + rb + '|' + al; let b = m.get(key); if (!b) m.set(key, b = { col, r: rb, a: al, p: new Path2D() }); b.p.moveTo(X + rb, Y); b.p.arc(X, Y, rb, 0, 7); };
    Lg.ents.forEach((e, k) => { if (e.place || !brOk(e)) return; const X = sx(e.x) + e.fu * sp, Y = sy(e.y) + e.fv * sp; if (X < -8 || Y < -8 || X > W + 8 || Y > H + 8) return;
      if (!vis[k]) { e.ox = e.oy = 0; e.noHit = true; addTo(dimB, '#8d95a6', 1.6 * zd, 0.32, X, Y); return; }   // outside the field filter: a faint grey dot
      const n = cn[k] || 0, on = n > 0, r = on ? (1.9 + 0.55 * Math.sqrt(Math.min(n, 60))) * zd : 1.5 * zd, inF = inArea(e), w = lw ? lw[k] : -1;
      e.ox = e.fu * sp; e.oy = e.fv * sp; e.grp = null; e.noHit = false; viewKs.push(k); nCo++;
      if (w > 0) { linked.push(k); return; }
      const al = (on ? (inF ? 0.92 : 0.3) : (inF ? 0.6 : 0.2)) * (w === 0 ? 0.3 : 1), dm = domOf(e), col = dm ? TK.domain[dm] : NODOM();
      addTo(on ? onB : offB, col, r, al, X, Y); if (on && inF) cand.push({ k, x: X, y: Y, n, r }); });
    const paintB = (m, rim) => { for (const b of [...m.values()].sort((x, y) => x.r - y.r)) { ctx.globalAlpha = b.a; if (rim) { ctx.strokeStyle = bg; ctx.lineWidth = 0.9; ctx.stroke(b.p); } ctx.fillStyle = b.col; ctx.fill(b.p); } };
    ctx.save(); ctx.globalCompositeOperation = 'source-over'; paintB(dimB, false); paintB(offB, true); paintB(onB, true); ctx.restore();
    cand.sort((p, q) => q.n - p.n); for (const q of cand.slice(0, 40)) { geo.dotsNow.push([q.x, q.y, q.r + 1]); coTop.push({ k: q.k, x: q.x, y: q.y, n: q.n, r: q.r, one: true }); } }
  neonQ.sort((a, b) => (cn[a[0]] || 0) - (cn[b[0]] || 0)); const haloFrom = Math.max(0, neonQ.length - 24);   // the soft clamp: only the 24 biggest circles of a scene carry a halo, so a dense city does not sum to a white blob
  neonQ.forEach(([k, X0, Y0], qi) => { const e = Lg.ents[k], on = cn[k] > 0, r = tierR(cn[k]), col = coTypeCol(e), inF = inArea(e), a = inF ? (on ? 0.95 : 0.55) : 0.3;
    if (on && inF && qi >= haloFrom && /^#[0-9a-f]{6}$/i.test(col)) { const [r0, g0, b0] = hexRgb(col), R = r * 2.2 + 2, gd = ctx.createRadialGradient(X0, Y0, 0, X0, Y0, R); gd.addColorStop(0, `rgba(${r0},${g0},${b0},0.2)`); gd.addColorStop(1, `rgba(${r0},${g0},${b0},0)`); ctx.globalAlpha = 1; ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(X0, Y0, R, 0, 7); ctx.fill(); }   // a faint, small halo in the company's own colour (a third of the old circle's)
    ctx.globalAlpha = a; ctx.fillStyle = col; ctx.strokeStyle = bg; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(X0, Y0, r, 0, 7); ctx.fill(); ctx.stroke(); });
  if (screen && topLabels.length) {   // the ten largest named, compact two-line pills in the domain colour, none over another
    const brk = (t) => { t = String(t); if (t.length <= 14) return [t]; let b = -1, bs = 1e9; for (let i = 3; i < t.length - 3; i++) { if (t[i] !== ' ') continue; const sc = Math.abs(i - (t.length - i)); if (sc < bs) { bs = sc; b = i; } } return b < 0 ? [t] : [t.slice(0, b).trim(), t.slice(b).trim()]; };
    ctx.save(); ctx.font = '700 11px "Hanken Grotesk", system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    // one joint layout with the hub and region labels (DOM elements of the pills module): their boxes are obstacles that keep priority, the company pills move first, with a leader to
    // the circle when they had to move away; a long name wraps to two lines, never truncated
    const cr = cv.getBoundingClientRect(), sr0 = stage.getBoundingClientRect(), fx = W / Math.max(1, cr.width), obst = [];
    stage.querySelectorAll('.gp-lb, .gp-reg, .gp-pill, .gp-hub, .gp-pin, .atlas-zoom').forEach((el) => { if (el.hidden) return; const r = el.getBoundingClientRect(); if (r.width < 2) return; obst.push([(r.left - cr.left) * fx - 3, (r.top - cr.top) * fx - 3, (r.right - cr.left) * fx + 3, (r.bottom - cr.top) * fx + 3]); });
    if (placeLabelsMemo.n !== obst.length) { placeLabelsMemo.n = obst.length; requestAnimationFrame(() => draw()); }   // the hub labels land after this frame: once more with their boxes
    const used = obst.slice(), hit = (b) => used.some((q) => !(b[2] < q[0] || b[0] > q[2] || b[3] < q[1] || b[1] > q[3]));
    // the circles themselves are obstacles too (a pill never covers another company's circle)
    for (const [k2, X2, Y2] of neonQ) { const r2 = 5 + 1.3 * Math.sqrt(cn[k2] || 0) * 0.6; used.push([X2 - r2, Y2 - r2, X2 + r2, Y2 + r2]); }
    for (const l of topLabels) { const e = Lg.ents[l.k], ln = brk(coBy.has(e.slug) ? shortName(coBy.get(e.slug).name) : shortName(e.name)), w = Math.max(...ln.map((t) => ctx.measureText(t).width)) + 12, h = ln.length * 12 + 6;
      const cands = []; for (const d of [9, 22, 40, 62]) for (let a = 0; a < 8; a++) { const an = -Math.PI / 2 + a * Math.PI / 4; cands.push([l.x + Math.cos(an) * (w / 2 * Math.abs(Math.cos(an)) + d * 0.6 + (h / 2) * Math.abs(Math.sin(an)) + d * 0.4), l.y + Math.sin(an) * (h / 2 + d)]); }
      for (const [x, y] of cands) { const bx = [x - w / 2, y - h / 2, x + w / 2, y + h / 2];
        if (bx[0] < 4 || bx[1] < 4 || bx[2] > W - 4 || bx[3] > H - 4 || hit(bx)) continue; used.push(bx);
        const col = TK.domain[domOf(e)], far = Math.hypot(x - l.x, y - l.y) > h / 2 + 14;
        ctx.globalAlpha = 1; ctx.lineJoin = 'round'; ctx.strokeStyle = 'rgba(5,6,12,0.92)'; ctx.lineWidth = 3; ctx.fillStyle = '#ffffff';   // the area labels' style: plain bold text, a dark halo
        ln.forEach((t, i2) => { const ty = y - (ln.length - 1) * 6 + i2 * 12; ctx.strokeText(t, x, ty); ctx.fillText(t, x, ty); }); break; } }
    ctx.restore(); }
  const dl = [...dots.values()].sort((x, y) => (x.on - y.on) || x.r - y.r);
  for (const b of dl) { ctx.globalAlpha = b.a;
    if (b.on) { ctx.strokeStyle = bg; ctx.lineWidth = 1.2; ctx.stroke(b.p); ctx.fillStyle = b.col; ctx.fill(b.p); }
    else { ctx.strokeStyle = b.col; ctx.lineWidth = 1.3; ctx.stroke(b.p); } }
  // the place points: a glow, the core in the colour of its leading company's type, the count inside once it is big enough
  // the companies view: a group is sized by its companies (area ~ number), in the colour most of them have, with that number in it
  const majCol = (G) => { const n = new Map(); let best = null, bn = 0; for (const k of G.ks) { const c = coTypeCol(Lg.ents[k]), v = (n.get(c) || 0) + 1; n.set(c, v); if (v > bn) { bn = v; best = c; } } return best; };
  for (const G of novas) { const cm = coMode || bothMode, col = cm ? majCol(G) : coTypeCol(Lg.ents[G.ks[0]]), r = cm ? grpR(G.ks.length) : Math.min(15, (3 + 1.4 * Math.sqrt(Math.max(1, G.tot))) * zd * 0.8), R = r * 2.6, gd = cm ? null : ctx.createRadialGradient(G.x, G.y, 0, G.x, G.y, R);
    const inS = !cm || G.ks.some((k) => inArea(Lg.ents[k])); geo.dotsNow.push([G.x, G.y, r + 2]);
    if (!cm) { gd.addColorStop(0, col); gd.addColorStop(1, 'rgba(0,0,0,0)'); ctx.globalAlpha = 0.42; ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(G.x, G.y, R, 0, 7); ctx.fill(); }   // the companies views: no glow (hundreds of groups)
    ctx.globalAlpha = (cm ? 0.92 : 0.96) * (inS ? 1 : 0.33); ctx.fillStyle = col; ctx.strokeStyle = bg; ctx.lineWidth = cm ? 1 : 1.3; ctx.beginPath(); ctx.arc(G.x, G.y, r, 0, 7); ctx.fill(); ctx.stroke();
    if (screen && inS && (cm ? G.ks.length >= 4 : G.tot >= 10 || G.ks.length >= 4)) { const t = String(cm ? G.ks.length : G.tot || G.ks.length); ctx.save(); ctx.globalAlpha = 0.95; ctx.font = `700 ${Math.round(Math.max(8, Math.min(12, r * 0.95)))}px 'Hanken Grotesk', sans-serif`; ctx.textAlign = (r >= 7 || cm) ? 'center' : 'left'; ctx.textBaseline = 'middle';
      ctx.lineWidth = cm ? 0 : 3; ctx.strokeStyle = bg; ctx.fillStyle = (r >= 7 || cm) ? '#fff' : ink; const tx = (r >= 7 || cm) ? G.x : G.x + r + 3; if (!cm) ctx.strokeText(t, tx, G.y); ctx.fillText(t, tx, G.y + (cm ? 0.5 : 0)); ctx.restore(); } }
  // the clusters, over the names (as map-proto, where MapLibre draws them over the area canvas)
  const drawClusters = () => { if (!PA.circles.length) return; ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of PA.circles) { const col = PA.M.classRgb(c.n) || [29, 58, 110]; ctx.globalAlpha = 0.92 * clW; ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`; ctx.beginPath(); ctx.arc(c.x, c.y, c.r, 0, 7); ctx.fill();
      ctx.globalAlpha = clW; ctx.strokeStyle = '#05060a'; ctx.lineWidth = 1.2; ctx.stroke();
      if (screen) { const t = c.n >= 1000 ? (c.n / 1000).toFixed(c.n >= 10000 ? 0 : 1) + 'k' : String(c.n); ctx.font = `600 ${c.n < 3 ? 10 : c.n < 10 ? 11 : c.n < 30 ? 12 : c.n < 100 ? 13 : c.n < 300 ? 14 : c.n < 1000 ? 15 : 16}px system-ui, sans-serif`; ctx.fillStyle = '#05060a'; ctx.fillText(t, c.x, c.y); } }
    ctx.restore(); };
  // the number of companies in a stack of three or more, small, beside its dot (on screen)
  if (screen && piles.length) { ctx.save(); ctx.globalAlpha = 0.85; ctx.font = `600 ${Math.round(9 * Math.min(1.2, zd))}px 'Hanken Grotesk', sans-serif`; ctx.textBaseline = 'middle'; ctx.lineWidth = 3; ctx.strokeStyle = bg; ctx.fillStyle = ink;
    for (const [g, r] of piles) geo.dotsNow.push([g.X0, g.Y0, r + 2]);
    for (const [g, r] of piles) { const t = String(g.n); ctx.strokeText(t, g.X0 + r + 2, g.Y0); ctx.fillText(t, g.X0 + r + 2, g.Y0); } ctx.restore(); }
  for (const k of linked) { const e = Lg.ents[k], X0 = sx(e.x) + (e.ox || 0), Y0 = sy(e.y) + (e.oy || 0), hs = regionRgb(e.c1, T.pointL, T.C).join(','), r = (1.6 + 1.1 * Math.sqrt(cn[k] || 1)) * zf, R = r * (2 + 2.5 * lw[k]), gd = ctx.createRadialGradient(X0, Y0, 0, X0, Y0, R);
    gd.addColorStop(0, `rgba(${hs},${0.45 * lw[k] * Math.min(1, Math.sqrt(40 / Math.max(1, linked.length)))})`); gd.addColorStop(1, `rgba(${hs},0)`); ctx.globalAlpha = 1; ctx.fillStyle = gd; ctx.beginPath(); ctx.arc(X0, Y0, R, 0, 7); ctx.fill();
    ctx.fillStyle = `rgb(${hs})`; ctx.beginPath(); ctx.arc(X0, Y0, r, 0, 7); ctx.fill(); }
  // the companies view: the 10 companies with most open roles in view get a plain name beside their dot or group; names are placed before anything else is laid out around them
  if ((coMode || bothMode || denseMode) && screen && !light && coTop.length) {
    const N = denseMode ? (W < 600 ? 3 : 6) : W < 600 ? 5 : 10, top = coTop.filter((q) => q.n > 0 && inArea(Lg.ents[q.k])).sort((p, q) => q.n - p.n).slice(0, 40), used = [[W - 56, 0, W, 180]], shown = [];
    const cr0 = cv.getBoundingClientRect(), sr1 = stage.getBoundingClientRect(), fx0 = W / Math.max(1, cr0.width);
    stage.querySelectorAll('.gp-lb, .gp-reg, .gp-pill, .gp-pin, .atlas-zoom').forEach((el) => { if (el.hidden) return; const r = el.getBoundingClientRect(); if (r.width < 2) return; used.push([(r.left - cr0.left) * fx0 - 2, (r.top - cr0.top) * fx0 - 2, (r.right - cr0.left) * fx0 + 2, (r.bottom - cr0.top) * fx0 + 2]); });
    const marks = geo.dotsNow.map((d) => [d[0] - d[2], d[1] - d[2], d[0] + d[2], d[1] + d[2]]), hitB = (b0, arr) => arr.some((u) => !(b0[2] < u[0] || b0[0] > u[2] || b0[3] < u[1] || b0[1] > u[3]));
    ctx.save(); ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    const slugs = new Set(); for (const q of top) { if (shown.length >= N) break; const e = Lg.ents[q.k]; if (slugs.has(e.slug)) continue; const nm = shortName(coBy.has(e.slug) ? coBy.get(e.slug).name : e.name); if (/[a-z]{15,}/.test(nm)) continue; ctx.font = "600 11px 'Hanken Grotesk', system-ui, sans-serif";
      const w = ctx.measureText(nm).width, rr = q.r + 3; let pick1 = null;
      for (const [dx, dy, al] of [[1, 0, 'left'], [-1, 0, 'right'], [0, -1, 'center'], [0, 1, 'center'], [1, -1, 'left'], [-1, -1, 'right'], [1, 1, 'left'], [-1, 1, 'right']]) {
        const tx = q.x + dx * (rr + (dx ? 2 : 0)), ty = q.y + dy * (rr + 8), x0 = al === 'left' ? tx : al === 'right' ? tx - w : tx - w / 2, b0 = [x0 - 2, ty - 8, x0 + w + 2, ty + 8];
        if (b0[0] < 4 || b0[2] > W - 4 || b0[1] < 4 || b0[3] > H - 4 || hitB(b0, used)) continue; if (marks.some((m) => !(b0[2] < m[0] || b0[0] > m[2] || b0[3] < m[1] || b0[1] > m[3]) && !(Math.abs((m[0] + m[2]) / 2 - q.x) < 1 && Math.abs((m[1] + m[3]) / 2 - q.y) < 1))) continue;
        pick1 = { tx, ty, al, b0 }; break; }
      if (!pick1) continue; used.push(pick1.b0); shown.push(q.k); slugs.add(e.slug);
      ctx.textAlign = pick1.al; ctx.globalAlpha = 0.95; ctx.lineWidth = 3; ctx.strokeStyle = bg; ctx.fillStyle = ink; ctx.strokeText(nm, pick1.tx, pick1.ty); ctx.fillText(nm, pick1.tx, pick1.ty); }
    ctx.restore(); geo.namedNow = shown.length; geo.nameBoxes = used.slice(1); }
  // the places: a dot sized by its open roles (1.5 to 7 px) in its density colour, like the stars; the big ones last, on top
  const rOf = (e) => (1.5 + 5.5 * (Math.sqrt(e.n) - 1) / Math.max(1e-9, Math.sqrt(Lg.nMax) - 1)) * zf, pl = [];
  Lg.ents.forEach((e, k) => { if (e.place && vis[k] && Lg.coAt.has(k)) { const X0 = sx(e.x), Y0 = sy(e.y); if (inBox(X0, Y0)) pl.push(k); } });   // only cities that have companies
  pl.sort((a, b) => Lg.ents[a].n - Lg.ents[b].n);
  // no dots for the cities: the map is the borders and the companies; a city with companies is named (below)
  ctx.globalAlpha = 1;
  // the frame is kept for the view tween, except on the one zoomable map (it flies live; a copy of the canvas every frame slows the zoom)
  if (o.keep && (!geoUni() || !iact)) { const kf = base || (base = { c: document.createElement('canvas') }); kf.c.width = ctx.canvas.width; kf.c.height = ctx.canvas.height; kf.c.getContext('2d').drawImage(ctx.canvas, 0, 0); kf.z = { ...st.z }; }
  const counts = { logos: logoCand, areas: 0, places: pl.length, companies: nCo, lens: 0, fresh: 0, clusters: PA.circles.length, tier: paTier(deg), deg, dotsOn, clOn };
  if (!light && PA.ready && geoUni() && coMode) paNames(ctx, Lg, { deg, zc, areaA: areaA * 0.45, screen, counts, trueMap, dim: true, avoid: (geo.nameBoxes || []).concat(geo.dotsNow.map((d) => [d[0] - d[2], d[1] - d[2], d[0] + d[2], d[1] + d[2]])) });
  else if (!light && PA.ready && geoUni() && !coMode) { if (!PILLS.on) paNames(ctx, Lg, { deg, zc, areaA, screen, counts, trueMap }); }
  else if (!light && denseMode && PILLS.on) { /* the pills module names the areas (also its first frame has none: no second look, no capitals) */ }
  else if (!light) {
    const boxes = screen ? [[W - 56, 0, W, 180]] : [], lr = st.size * BW, lcx = sx(st.lens.x), lcy = sy(st.lens.y), inl = (e) => lr > 0 && (sx(e.x) - lcx) ** 2 + (sy(e.y) - lcy) ** 2 <= lr * lr, OPP = screen ? 8 * ts : 0;
    // label scale: a small map (a phone) gets smaller tags
    const fk = Math.max(0.6, Math.min(1.15, Math.sqrt(Math.min(W, H * 1.4) / 700))), tsl = ts * fk;
    // what a name must keep clear of: the other names, every place's dot (hotspots: the big ones), and, as a soft cost, the companies' dots
    const pdots = [];   // no city dots are drawn: what names keep clear of is the companies' dots (the crowd cost)
    const CELL = 24 * tsl, gw = Math.ceil(W / CELL) + 1, gh = Math.ceil(H / CELL) + 1, grid = new Uint16Array(gw * gh);
    Lg.ents.forEach((e, k) => { if (e.place || !vis[k]) return; const X0 = sx(e.x), Y0 = sy(e.y); if (X0 >= 0 && Y0 >= 0 && X0 < W && Y0 < H) grid[Math.floor(Y0 / CELL) * gw + Math.floor(X0 / CELL)]++; });
    const dotsIn = (b) => { let c = 0; for (let gy = Math.max(0, Math.floor(b[1] / CELL)); gy <= Math.min(gh - 1, Math.floor(b[3] / CELL)); gy++) for (let gx = Math.max(0, Math.floor(b[0] / CELL)); gx <= Math.min(gw - 1, Math.floor(b[2] / CELL)); gx++) c += grid[gy * gw + gx]; return c; };
    const hitDot = (b, skip, minN, m) => pdots.some((q) => q.k !== skip && q.n >= minN && !(q.x + q.r + m < b[0] || q.x - q.r - m > b[2] || q.y + q.r + m < b[1] || q.y - q.r - m > b[3]));
    // the candidates are tried in order; the best is the one on the fewest company dots (a little more for each step down the list), and none
    // that touches another name, the controls, the lens, or a place's dot (o2.minN: only the places with at least that many roles)
    const place = (lines, cands, free, pad = 0, o2 = {}) => { let best = null;
      cands.forEach(([x, y, a], idx) => { const lg = labelLayout(ctx, lines, x, y, a, tsl), b = lg.box;
        if (b[0] < 4 || b[1] < 4 || b[2] > W - 4 || b[3] > H - 4) return;
        if (screen && !free) { const nx = Math.max(b[0], Math.min(lcx, b[2])), ny = Math.max(b[1], Math.min(lcy, b[3])); if (Math.hypot(nx - lcx, ny - lcy) < lr) return; }
        for (let i = 0; i < boxes.length; i++) { const q = boxes[i], m = pad * (q.area ? 2 : 1); if (!(b[2] + m < q[0] || b[0] - m > q[2] || b[3] + m < q[1] || b[1] - m > q[3])) return; }
        if (hitDot(b, o2.skip, o2.minN || 0, 2 * tsl)) return;
        const c = dotsIn(b); if (c > (o2.maxDots ?? 1e9)) return;
        const sc = o2.first ? idx : c + 0.2 * idx; if (!best || sc < best.sc) best = { lg, b, sc }; });   // first: the first that fits (an area's name: its middle before anything else)
      if (!best) return false; boxes.push(best.b);
      if (o2.pill) { const b = best.b, q = 3 * tsl; ctx.save(); ctx.globalAlpha = 0.9; ctx.fillStyle = paper; ctx.strokeStyle = ink; ctx.lineWidth = 1; ctx.beginPath(); ctx.roundRect(b[0] - q, b[1] - q * 0.6, b[2] - b[0] + 2 * q, b[3] - b[1] + 1.2 * q, 5 * tsl); ctx.fill(); ctx.globalAlpha = 0.45; ctx.stroke(); ctx.restore(); }
      labelDraw(ctx, best.lg, halo); return best.b; };
    // the areas are named, each once, at the level the view calls for: the continents on a world map, the countries on a continent, then the shapes the scope is
    // drawn in (states, districts). A name sits inside its area (in the middle of its shapes, weighted by their roles, else inside the one with most roles), with the number of companies in it
    // under it; an area too small on screen for its name has none. The companies are only their dots (their names come with the lens and the cards).
    const level = geoLevel(Lg), ccOfId = (id) => String(id).slice(0, 2), lvOk = !coMode || level !== 'shape';
    const gkey = (s) => (level === 'continent' ? (CONTINENT[ccOfId(s.id)] ? 'k:' + CONTINENT[ccOfId(s.id)] : '') : level === 'country' ? 'c:' + ccOfId(s.id) : 's:' + s.id);
    const groups = new Map();
    for (const s of Lg.shapes) { if (!s.pr.length) continue; const key = gkey(s); if (!key) continue; let g = groups.get(key);
      if (!g) groups.set(key, (g = { key, shapes: [], ar: 0, w: 0, x: 0, y: 0, roles: 0, cos: 0 })); const w = ((s.roles || 0) + 1) * Math.sqrt(s.ar);   // the middle leans to where the roles are
      g.shapes.push(s); g.ar += s.ar; g.w += w; g.x += s.lx * w; g.y += s.ly * w; g.roles += s.roles || 0; }
    Lg.ents.forEach((e, k) => { if (e.place || !vis[k]) return; const sh = geoShapeOf(Lg, e), g = sh && groups.get(gkey(sh)); if (g) g.cos++; });
    const nameOfGroup = (g) => { const v = g.key.slice(2);
      if (g.key[0] === 'k') return pick(CONTINENT_NAME[v][0], CONTINENT_NAME[v][1]);
      if (g.key[0] === 'c') { const one = g.shapes.find((x) => x.kind === 'country'); if (one) return geoNameOf(one); try { return new Intl.DisplayNames([isDe() ? 'de' : 'en'], { type: 'region' }).of(v) || v; } catch (e) { return v; } }
      return geoNameOf(g.shapes[0]); };
    const tm = ctx.getTransform(), inGroup = (g, x, y) => g.shapes.some((sh) => ctx.isPointInPath(sh.path, tm.a * x + tm.e, tm.d * y + tm.f, 'evenodd'));   // the point is in device pixels
    const capA = Math.round((many ? 80 : 40) * ks);
    ctx.letterSpacing = (0.9 * tsl) + 'px';
    for (const g of [...groups.values()].filter((x) => lvOk && (coMode ? x.cos > 0 : x.roles > 0 || x.cos > 0)).sort((a, b) => (coMode ? b.cos - a.cos : b.roles - a.roles || b.cos - a.cos))) { if (counts.areas >= capA) break;
      const fs = Math.round(9 + Math.min(2, Math.log10(1 + g.roles + g.cos) * 0.7)), nm = nameOfGroup(g);   // small, like the page's text: 9 to 11 px
      const lines = wrapText(nm.toUpperCase(), 18, 2).map((t) => ({ t, fs, face: '600', alpha: 0.82, color: T.areaInk || ink }));
      if (g.cos) lines.push({ t: g.cos.toLocaleString() + ' ' + (g.cos === 1 ? pick('company', 'Firma') : pick('companies', 'Firmen')), fs: 8, face: '500', alpha: 0.7, color: T.subInk || ink });
      const lb = labelLayout(ctx, lines, 0, 0, 'center', tsl).box; if (g.ar < 0.9 * (lb[2] - lb[0]) * (lb[3] - lb[1])) continue;   // too small on screen for its name
      const cx = g.x / g.w, cy = g.y / g.w, cands = [], big = [...g.shapes].sort((a, b) => (b.roles || 0) - (a.roles || 0) || b.ar - a.ar);
      if (inGroup(g, cx, cy)) cands.push([cx, cy, 'center']);
      for (const sh of big.slice(0, 6)) cands.push([sh.lx, sh.ly, 'center']);
      const s0 = big[0], step = Math.max(10 * tsl, (lb[2] - lb[0]) / 2), lat = []; let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;   // and a lattice inside the largest shape
      for (const q of s0.pr) for (let k2 = 0; k2 < q.length; k2 += 2) { x0 = Math.min(x0, q[k2]); x1 = Math.max(x1, q[k2]); y0 = Math.min(y0, q[k2 + 1]); y1 = Math.max(y1, q[k2 + 1]); }
      for (let y = y0; y <= y1; y += step * 0.6) for (let x = x0; x <= x1; x += step) if (ctx.isPointInPath(s0.path, tm.a * x + tm.e, tm.d * y + tm.f, 'evenodd')) lat.push([x, y, 'center']);
      lat.sort((p1, p2) => Math.hypot(p1[0] - cx, p1[1] - cy) - Math.hypot(p2[0] - cx, p2[1] - cy)); cands.push(...lat.slice(0, 40));
      const ab = place(lines, cands, true, 0, { first: true }); if (ab) { ab.area = true; counts.areas++; } }
    ctx.letterSpacing = '0px';
  }
  drawClusters();
  if (screen) {   // the lens, its sample and the open point's ring
    const r = st.size * BW, lx = sx(st.lens.x), ly = sy(st.lens.y); ctx.globalAlpha = 1; if (lensOn()) { ctx.strokeStyle = ink; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.arc(lx, ly, r, 0, 7); ctx.stroke(); ctx.setLineDash([]); }
    ctx.strokeStyle = ink; ctx.lineWidth = 1.2; ctx.globalAlpha = 0.8; st.sample.forEach((k) => { const e = Lg.ents[k]; if (!e) return; ctx.beginPath(); ctx.arc(sx(e.x) + (e.ox || 0), sy(e.y) + (e.oy || 0), 6, 0, 7); ctx.stroke(); }); ctx.globalAlpha = 1;   // the companies listed below: a ring round their dot
    if (sel && sel.ly === Lg && vis[sel.k]) { const e = Lg.ents[sel.k]; ctx.strokeStyle = T.linkInk || ink; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(sx(e.x), sy(e.y), (e.place ? rOf(e) : 3) + 4, 0, 7); ctx.stroke(); } }
  return { shown: pl.length + nCo, counts };
}
// the names of place map A on this canvas (PlaceA.labelItems / paintLabels, with this page's projection; the morph moves the scope shapes' label points)
function paNames(ctx, Lg, o) { const M = PA.M, G = M.GEO, D = PA.D, tier = paTier(o.deg), F = geoFrame(), k = F.p * st.z.s, fa = 0.82 * o.areaA, na = PA.ctl.nameAlpha(o.zc), small = W < 600;
  const fromWorld = (wx, wy) => paXY(wx, wy), items = [], seen = new Set();
  // the scope's own shapes (and counties) give the label point and the on-screen area of their unit (so the names follow the morph)
  const at = new Map(); const addAt = (key, s) => { if (!s.pr.length || !(s.ar > 0)) return; let a = at.get(key); if (!a) at.set(key, (a = { x: 0, y: 0, ar: 0, w: 0 })); const w = Math.sqrt(s.ar); a.x += s.lx * w; a.y += s.ly * w; a.w += w; a.ar += s.ar; };
  for (const s of Lg.shapes) { const cc = String(s.id).slice(0, 2); addAt('country:' + (s.kind === 'country' ? s.id : cc), s); if (s.kind !== 'country') addAt('state:' + String(s.id).slice(0, 3), s); if (s.kind === 'district') addAt('county:' + s.id, s); }
  for (const c of Lg.counties) addAt('county:' + c.id, c);
  const unitAt = (lv, u) => { const a = at.get(lv + ':' + u.id); if (a && a.w) return [a.x / a.w, a.y / a.w, a.ar]; if (!o.trueMap) return null; const [x, y] = fromWorld(u.mx, u.my); return [x, y, u.areaWorld * k * k]; };
  const nameOf = (lv, u) => { if (lv === 'country') { const sh = Lg.shapes.find((s) => s.kind === 'country' && s.id === u.id); return sh ? geoNameOf(sh) : (() => { try { return new Intl.DisplayNames([isDe() ? 'de' : 'en'], { type: 'region' }).of(u.id) || u.name; } catch (e) { return u.name; } })(); }
    if (lv === 'state') return isDe() ? STATE_DE[u.id] || u.name : u.name; if (lv === 'region') return isDe() ? u.de || u.name : u.name; const sh = Lg.shapes.concat(Lg.counties).find((s) => s.id === u.id); return sh ? geoNameOf(sh) : u.name; };
  const withCounties = new Set(G.counties.filter((c) => c.n > 0).map((c) => c.cc)), regs = (G.regions || []).filter((r) => PA.ne.has(r.cc)), withRegions = new Set(regs.map((r) => r.cc));
  const set = tier === 'country' ? G.countries.map((u) => ['country', u]) : tier === 'state' ? [...G.states.map((u) => ['state', u]), ...regs.map((u) => ['region', u]), ...G.countries.filter((u) => u.id !== 'DE' && !withRegions.has(u.id)).map((u) => ['country', u])]
    : [...G.counties.map((u) => ['county', u]), ...regs.filter((u) => !withCounties.has(u.cc)).map((u) => ['region', u]), ...G.countries.filter((u) => !withCounties.has(u.id) && !withRegions.has(u.id)).map((u) => ['country', u])];
  // country-only figures never float as free labels (PlaceA 3b92e864cb): a country's own figure is the second small line of its name; the
  // figures of countries whose name is not drawn add up in one chip, top right below this page's zoom controls (its corner reserved first)
  const top = o.screen ? 186 : 8, chipW = Math.min(W - 16, 230), chipBox = [W - 8 - chipW, top + 2, W - 8, top + 22];
  const boxes = (o.screen ? [[W - 56, 0, W, 180], chipBox] : [chipBox]).concat(o.avoid || []), hit = (bx) => boxes.some((q) => bx[0] < q[2] && bx[2] > q[0] && bx[1] < q[3] && bx[3] > q[1]);
  for (const [lv, u] of set.filter(([, u]) => u.n > 0).sort((a, b) => b[1].n - a[1].n)) { if (items.length >= 60) break;
    const p = unitAt(lv, u); if (!p) continue; const [x, y, areaPx] = p; if (x < 0 || y < 20 || x > W || y > H - 20) continue;
    const fs = Math.max(small ? 10 : 11, Math.min(o.dim ? 13 : 22, Math.round(Math.sqrt(areaPx) / 8))), co = !o.dim && lv === 'country' ? D.coOnly[u.id] || 0 : 0, t = nameOf(lv, u), cnt = o.dim ? '' : u.n.toLocaleString(isDe() ? 'de-DE' : 'en');
    ctx.font = `600 ${fs}px system-ui,sans-serif`; const t1 = ctx.measureText(t).width; ctx.font = `500 ${Math.round(fs * 0.85)}px system-ui,sans-serif`; const t2 = ctx.measureText(cnt).width;
    const s2 = Math.round(fs * 0.7), ctext = co ? `+${co.toLocaleString(isDe() ? 'de-DE' : 'en')} ${pick('country-only', 'nur Land')}` : ''; ctx.font = `500 ${s2}px system-ui,sans-serif`; const t3 = co ? ctx.measureText(ctext).width : 0;
    const tw = Math.max(t1, t2, t3) + 8, th = (o.dim ? fs * 1.4 : fs * 2.3) + (co ? s2 * 1.3 : 0), bx = [x - tw / 2, y - th / 2, x + tw / 2, y + th / 2];
    if (areaPx < 1.4 * tw * th || hit(bx) || bx[0] < 2 || bx[2] > W - 2) continue; boxes.push(bx); items.push({ t, x, y, fs, cnt, ctext, sm: s2, rgb: u.rgb }); if (lv === 'country') seen.add(u.id); }
  let rest = 0; if (!o.dim) for (const k in D.coOnly) if (!seen.has(k)) rest += D.coOnly[k];
  if (rest > 0) items.push({ chip: true, t: `${pick('not placed', 'ohne Ort')}: ${rest.toLocaleString(isDe() ? 'de-DE' : 'en')} ${pick('country-only', 'nur Land')}`, x: chipBox[2], y: (chipBox[1] + chipBox[3]) / 2 });
  ctx.save(); ctx.globalAlpha = Math.max(0, Math.min(1, na)) * (o.dim ? 0.5 : 1); ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.lineJoin = 'round';
  for (const p of items) { const ink = M.PlaceA.inkFor(p.rgb, fa, 'name'), am = M.PlaceA.inkFor(p.rgb, fa, 'amber'); ctx.lineWidth = 3.2;
    if (p.chip) { ctx.save(); ctx.font = '600 11px system-ui,sans-serif'; ctx.textAlign = 'right'; const w = ctx.measureText(p.t).width + 14; ctx.globalAlpha = 0.9; ctx.fillStyle = '#0b1424'; ctx.strokeStyle = '#3a4a6a'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.roundRect(p.x - w, p.y - 10, w, 20, 6); ctx.fill(); ctx.stroke(); ctx.globalAlpha = 1; ctx.fillStyle = '#f2b36b'; ctx.fillText(p.t, p.x - 7, p.y); ctx.restore(); continue; }
    const y = p.y - (p.ctext ? p.sm * 0.6 : 0); ctx.strokeStyle = ink.halo;
    ctx.font = `600 ${p.fs}px system-ui,sans-serif`; ctx.strokeText(p.t, p.x, y - p.fs * 0.55); ctx.fillStyle = ink.text; ctx.fillText(p.t, p.x, y - p.fs * 0.55);
    if (p.cnt) { ctx.font = `500 ${Math.round(p.fs * 0.85)}px system-ui,sans-serif`; ctx.strokeText(p.cnt, p.x, y + p.fs * 0.6); ctx.fillStyle = ink.text; ctx.fillText(p.cnt, p.x, y + p.fs * 0.6); }
    if (p.ctext) { ctx.font = `500 ${p.sm}px system-ui,sans-serif`; ctx.strokeStyle = am.halo; ctx.strokeText(p.ctext, p.x, y + p.fs * 0.6 + p.sm * 1.5); ctx.fillStyle = am.text; ctx.fillText(p.ctext, p.x, y + p.fs * 0.6 + p.sm * 1.5); } }
  ctx.restore(); o.counts.areas = items.filter((p) => !p.chip).length; o.counts.chip = items.some((p) => p.chip); PA.lastLabels = items.map((p) => [p.t, p.cnt || '', p.ctext || '']); }
// a lon/lat on the map in view at the morph t (owner 2026-11-30, item 14d: a distortion must not move a hub or a pin off its land). The true map: paXY.
// Under a distortion the point moves with the shape it lies in (the drawn level's finest shape holding its true position; with a country hint cc, a
// shape of that country, else the nearest one of it): by the inverse-distance mean (power 4, at most 400 outline points) of that shape's outline
// moves, and if that lands outside the shape as drawn, back along the line from the label point of its ring to inside the outline. A point in no
// shape (and none of its country within GEO_SNAP_KM) is off what the level draws under a distortion: it is put off screen. Cached per level, t and point.
const GEO_SNAP_KM = 30;
const ccOfShape = (s) => (s.kind === 'country' ? s.id : ({ EL: 'GR', UK: 'GB' })[String(s.id).slice(0, 2)] || String(s.id).slice(0, 2));
function geoProject(lon, lat, cc) { const r = lat * Math.PI / 180, wx = (lon + 180) / 360, wy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
  if (!geoUni() || geo.t < 0.02) return paXY(wx, wy);
  const Lg = geoLay(), f = Lg.fit; if (!Lg.box || !f || !Lg.shapes.length) return paXY(wx, wy);
  const t = geo.t, gx = (wx - Lg.box[0]) / Lg.k, gy = (wy - Lg.box[1]) / Lg.k, key = gx.toFixed(6) + ',' + gy.toFixed(6) + '|' + (cc || '');
  if (!Lg.pj || Lg.pj.t !== t) Lg.pj = { t, m: new Map() }; let q = Lg.pj.m.get(key);
  if (!q) { q = geoMorphPt(Lg, gx, gy, t, cc); if (Lg.pj.m.size > 20000) Lg.pj.m.clear(); Lg.pj.m.set(key, q); }
  return q ? [sx(0.5 + (q[0] - f.mx) * f.p / BW), sy(0.5 + (q[1] - f.my) * f.p / BH)] : [-1e5, -1e5]; }
function geoMorphPt(Lg, gx, gy, t, cc) {
  let s = geoShapeOf(Lg, { gx, gy });
  if (cc && (!s || ccOfShape(s) !== cc)) { let bd = Infinity; s = null;   // the hint's country: the shape of it whose outline is nearest, if within GEO_SNAP_KM (a coast, a coarse outline)
    for (const z of Lg.shapes) { if (ccOfShape(z) !== cc) continue; for (const ring of z.rings) { const st2 = Math.max(1, Math.floor(ring.length / 200)); for (let i = 0; i < ring.length; i += st2) { const d = (ring[i][0] - gx) ** 2 + (ring[i][1] - gy) ** 2; if (d < bd) { bd = d; s = z; } } } }
    if (s && Math.sqrt(bd) * Lg.k * 40075 > GEO_SNAP_KM) s = null; }   // further away: the point is outside what this level draws
  if (!s) return null;
  if (!s.tr) s.tr = s.rings.map((ring) => { const a = new Float64Array(ring.length * 2); ring.forEach((v, i) => { a[2 * i] = v[0]; a[2 * i + 1] = v[1]; }); return a; });
  if (s.mrT !== t) { s.mrT = t; s.mr = s.rings.map((ring) => { const a = new Float64Array(ring.length * 2); ring.forEach((v, i) => { a[2 * i] = geoAt(v[0], v[4] ?? (v[0] + v[2]) / 2, v[2], t); a[2 * i + 1] = geoAt(v[1], v[5] ?? (v[1] + v[3]) / 2, v[3], t); }); return a; }); }
  let nv = 0; for (const a of s.tr) nv += a.length / 2; const step = Math.max(1, Math.floor(nv / 400)); let sw = 0, dx = 0, dy = 0;
  s.tr.forEach((a, ri) => { const m = s.mr[ri]; for (let i = 0; i < a.length; i += 2 * step) { const d2 = (a[i] - gx) ** 2 + (a[i + 1] - gy) ** 2 + 1e-14, w = 1 / (d2 * d2); sw += w; dx += w * (m[i] - a[i]); dy += w * (m[i + 1] - a[i + 1]); } });
  const p = [gx + dx / sw, gy + dy / sw]; if (inRings(s.mr, p[0], p[1])) return p;
  let ri = s.tr.findIndex((a) => inRings([a], gx, gy)); if (ri < 0) { let bd = Infinity; s.tr.forEach((a, k) => { for (let i = 0; i < a.length; i += 2) { const d = (a[i] - gx) ** 2 + (a[i + 1] - gy) ** 2; if (d < bd) { bd = d; ri = k; } } }); }
  let an = labelPoint(s.mr[ri]); if (!inRings(s.mr, an[0], an[1])) { let big = 0; s.mr.forEach((m, k) => { if (m.length > s.mr[big].length) big = k; }); an = labelPoint(s.mr[big]); if (!inRings(s.mr, an[0], an[1])) return null; }   // a tiny ring: its label point may miss it; then the largest ring's; else not drawn
  let lo = 0, hi = 1; for (let k = 0; k < 18; k++) { const mid = (lo + hi) / 2, x = an[0] + (p[0] - an[0]) * mid, y = an[1] + (p[1] - an[1]) * mid; if (inRings(s.mr, x, y)) lo = mid; else hi = mid; }
  lo *= 0.85; return [an[0] + (p[0] - an[0]) * lo, an[1] + (p[1] - an[1]) * lo]; }   // a step back from the outline, so it stays inside when drawn (rounded to pixels)
// the narrow API of the pills module (atlas-geo-pills.js): the stage, the place data, the projection, the view and a fly-to
const pillsApi = () => ({ handOff: (e, act) => handOff(e, act), tapAt: () => hook.tapAt, stage, PA, L, pick, isDe, dataUrl, coLogo, companyLink, regions: () => (PA.ready ? (PA.M.GEO.regions || []).filter((r) => PA.ne.has(r.cc)) : []), neGen: () => PA.neGen, neCountryAt, viewMode: () => (geoLook() === 'co' ? 'co' : 'areas'), scopeId: () => (cfg.scopes[st.scope] || {}).id || '', viewRaw: () => geo.view, dense: () => geo.view === 'dense', nameBoxes: () => geo.nameBoxes || [], setViewMode: (v) => geoSetView(v), coName: (slug) => (coBy.has(slug) ? printCoName(coBy.get(slug).name) : null), W: () => W, H: () => H, GEO: () => GEO, data: (sid) => geo.data.get(sid) || null, selKey: () => PA.key, deg: () => geoDeg(),
  dots: () => geo.dotsNow || [],
  coColor: (slug) => { const e = coBy.get(slug), dm = e && TK ? domOf(e) : null; return dm ? TK.domain[dm] : null; },
  project: (lon, lat, cc) => geoProject(lon, lat, cc),   // cc: the country the point belongs to (keeps it on that country's land under a distortion)
  center: () => { const v = geoView(); return [v.x * 360 - 180, 180 / Math.PI * Math.atan(Math.sinh(Math.PI * (1 - 2 * v.y)))]; },
  fly: (lon, lat, deg, instant) => { const F = geoFrame(), r = lat * Math.PI / 180, wx = (lon + 180) / 360, wy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2, z1 = { s: Math.min(maxZoom(), 360 * W / (F.p * deg)), cx: 0.5 + (wx - F.mx) * F.p / BW, cy: 0.5 + (wy - F.my) * F.p / BH };
    cancelAnimationFrame(geo.fly); if (instant) { st.z = z1; draw(); setTimeout(() => { if (st.mode === 'geo') resample(); }, 0); } else geoFly(z1, () => { if (st.mode === 'geo') resample(); }); } });
function pillsTick(on) { if (!PILLS.on) return; if (PILLS.mod) { PILLS.mod.tick(on); return; } if (!on || !PA.ready || !geo.data.get('worldwide') || PILLS.tried) return; PILLS.tried = true;
  (PILLS.pre || import('./atlas-geo-pills.js')).then((M) => { if (!M) throw new Error('module missing'); PILLS.mod = M.init(pillsApi()); PILLS.mod.tick(st.mode === 'geo'); draw(); }).catch((e) => { console.warn('[pills] not loaded, the classic labels stay', e); PILLS.on = false; if (st.mode === 'geo') draw(); }); }
// the view's painter: the geography, or the atlas's own (roles, companies)
const paintAny = (ctx, P, o) => (P.geo ? paintGeo(ctx, P, o) : paintMap(ctx, P, o));
// the area panel in the geography: the shape under the lens, and the places and companies in the lens
function renderGeoArea(pool) { const Lg = lay(), s = lensOn() ? geoShapeAt(Lg, sx(st.lens.x), sy(st.lens.y)) : null, co = pool.filter((k) => !Lg.ents[k].place), cos = new Set(co.map((k) => Lg.ents[k].slug)).size, n = co.reduce((t, k) => t + visibleRoles(Lg.ents[k]).length, 0);
  $('atlas-area').innerHTML = `<span class="atlas-note">${L('This area', 'Dieser Bereich')}</span>`
    + (s ? `<b>${esc(geoNameOf(s))}</b><span class="atlas-note">${shapeN(s).toLocaleString()} ${L('open roles with a place in it', 'offene Stellen mit Ort darin')}</span>` : lensOn() ? `<span class="atlas-note">${L('No area under the lens', 'Keine Fläche unter der Lupe')}</span>` : `<b>${L('The map in view', 'Die Karte im Blick')}</b>`)
    + `<span>${cos} ${lensOn() ? L('companies in the lens', 'Firmen in der Lupe') : L('companies in view', 'Firmen im Blick')} · ${n.toLocaleString()} ${L('open roles at them', 'offene Stellen bei ihnen')} (${L('a company\'s card lists its roles', 'die Karte einer Firma nennt ihre Stellen')})</span>`; }
// the status line of the geography: what is shown, and the morph and the lens in brief
// the geography's method prose: one toggle, at most 70 characters wide (the colour scale above it stays visible)
const METHOD_OPEN = () => `<details class="atlas-method"><summary>${esc(pick('Counts & method', 'Zahlen & Methode'))}</summary><div class="gm">`;
function geoStatus(res, P) { const Lg = P.Ly, c = res.counts;
  if (!Lg.shapes.length && !Lg.ents.length) return L('There is no geography for this area in the file.', 'Für diesen Bereich gibt es in der Datei keine Geografie.');
  const link = lnk && lnk.to === 'geo' ? L(' The link lights companies only: the data does not place roles in cities.', ' Die Verknüpfung hebt nur Firmen hervor: die Daten ordnen Stellen keinen Städten zu.') : '';
  if (geo.view === 'dense' && geoUni()) {
    return denseLegend(Lg) + METHOD_OPEN() + L(`${c.companies.toLocaleString()} companies shown, each one a dot at its headquarters or branch, in the colour of its domain: larger with more open roles, small without. Companies on one spot fan out, so a city reads as a cluster. A field chosen above keeps the other companies as faint grey dots. Area names carry their open roles; zoom in for finer areas. Choose Areas to see the districts shaded by their open roles. Drag the lens to sample an area; zoom with + and − or the mouse wheel.`,
      `${c.companies.toLocaleString('de-DE')} Firmen gezeigt, jede ein Punkt an ihrem Sitz oder Standort, in der Farbe ihrer Domäne: größer mit mehr offenen Stellen, klein ohne. Firmen am selben Ort fächern sich auf, eine Stadt erscheint als Haufen. Ein oben gewähltes Fachgebiet lässt die übrigen Firmen als blasse graue Punkte stehen. Gebietsnamen tragen ihre offenen Stellen; für feinere Gebiete hineinzoomen. Unter Flächen sind die Kreise nach ihren offenen Stellen schattiert. Die Lupe ziehen, um einen Bereich zu sehen; mit + und − oder dem Mausrad zoomen.`) + link
      + `<span class="atlas-src">${L('Boundaries: Eurostat GISCO, NUTS 2024 counties, © EuroGeographics for the administrative boundaries; Natural Earth (public domain); place names GeoNames (CC BY 4.0).', 'Grenzen: Eurostat GISCO, NUTS-2024-Kreise, © EuroGeographics für die Verwaltungsgrenzen; Natural Earth (gemeinfrei); Ortsnamen GeoNames (CC BY 4.0).')}${WATER_CREDIT ? ' ' + WATER_CREDIT : ''}</span></div></details>`; }
  if (PA.ready && geoUni() && geoLook() === 'areas') {
    const legend = paLegend(c.tier, c.clOn) + ((c.dotsOn && c.companies) ? geoLegend(Lg) : '');
    return legend + METHOD_OPEN() + L(`Areas are shaded by their open roles per 1,000 km² on one scale for every country and level (shown above): the brighter, the more; grey, none. The hue marks the country; roles known only by their country are spread evenly over it. A name carries its count; "+N country-only" counts the roles that name only a country (a figure on the country, never a point). Zoom in for states and counties; from city level the roles gather into clusters with their number, and a company is a dot where no cluster covers it${c.dotsOn ? ` (${c.companies.toLocaleString()} shown, in the colour of its company type)` : ''}. Drag the bar under the map to morph from the true map to the map by roles, where each area is sized by its roles. Drag the lens to sample an area; zoom with + and − or the mouse wheel.`,
      `Flächen sind nach ihren offenen Stellen je 1.000 km² auf einer Skala für alle Länder und Ebenen schattiert (oben gezeigt): je heller, desto mehr; grau: keine. Der Farbton kennzeichnet das Land; Stellen nur mit Land sind gleichmäßig darüber verteilt. Ein Name trägt seine Zahl; „+N nur Land“ zählt die Stellen, die nur ein Land nennen (eine Zahl am Land, nie ein Punkt). Für Bundesländer und Kreise hineinzoomen; ab Stadtebene sammeln sich die Stellen in Gruppen mit ihrer Zahl, und eine Firma ist ein Punkt, wo keine Gruppe sie verdeckt${c.dotsOn ? ` (${c.companies.toLocaleString('de-DE')} gezeigt, in der Farbe ihres Unternehmenstyps)` : ''}. Die Leiste unter der Karte zieht von der echten Karte zur Karte nach Stellen, in der jede Fläche nach ihren Stellen groß ist. Die Lupe ziehen, um einen Bereich zu sehen; mit + und − oder dem Mausrad zoomen.`) + link
      + `<span class="atlas-src">${L('Boundaries: Eurostat GISCO, NUTS 2024 counties, © EuroGeographics for the administrative boundaries; Natural Earth (public domain); place names GeoNames (CC BY 4.0).', 'Grenzen: Eurostat GISCO, NUTS-2024-Kreise, © EuroGeographics für die Verwaltungsgrenzen; Natural Earth (gemeinfrei); Ortsnamen GeoNames (CC BY 4.0).')}${WATER_CREDIT ? ' ' + WATER_CREDIT : ''}</span></div></details>`; }
  return geoLegend(Lg) + METHOD_OPEN() + L(`${c.companies.toLocaleString()} companies shown. Areas are named at the level of the view (continents, countries, states, districts) with the companies in them; zoom in for finer areas. A company is a dot at its headquarters and at each branch, in the colour of its company type: filled with open roles (larger with more), a ring without. Grey areas have no open role. Drag the bar under the map to morph from the true map to the map by roles, where each area is sized by its roles. Drag the lens to sample an area; zoom with + and − or the mouse wheel.`,
    `${c.companies.toLocaleString('de-DE')} Firmen gezeigt. Flächen sind auf der Ebene der Ansicht benannt (Kontinente, Länder, Bundesländer, Kreise), mit den Firmen darin; für feinere Flächen hineinzoomen. Eine Firma ist ein Punkt an ihrem Sitz und an jedem Standort, in der Farbe ihres Unternehmenstyps: gefüllt mit offenen Stellen (größer mit mehr), ein Ring ohne. Graue Flächen haben keine offene Stelle. Die Leiste unter der Karte zieht von der echten Karte zur Karte nach Stellen, in der jede Fläche nach ihren Stellen groß ist. Die Lupe ziehen, um einen Bereich zu sehen; mit + und − oder dem Mausrad zoomen.`) + link + '</div></details>'; }
function geoBar() { const el = $('atlas-geo'); if (el) el.hidden = st.mode !== 'geo'; }
// the companies view colours by company type, unless no company on the map has one yet (the type field of company-types.json is still empty): then by
// domain, once, while the Colour control is untouched
function geoColAuto(Lg) { if (geo.colAuto || !CT || !CT.ids || !Lg.ents.length) return; geo.colAuto = true; const sel = $('atlas-cocol'); if (!sel || sel.value !== 'type' || geo.colTouched) return;
  if (!Lg.ents.some((e) => !e.place && CT.ids[e.slug] && CT.ids[e.slug][0])) { sel.value = 'domain'; syncPills(); } }
// switch the geography's view (the buttons, the pills module's address): areas or companies
function geoSetView(v) { v = v === 'areas' ? 'areas' : 'dense'; if (geo.view === v) return; geo.view = v; hidePop();
  document.querySelectorAll('#atlas-gview button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === v))); if (st.mode === 'geo') { draw(); resample(); } }
function geoStop() { if (geo.raf) cancelAnimationFrame(geo.raf); geo.raf = 0; geo.morph = false; }
function geoSetT(t) { geo.t = Math.max(0, Math.min(1, t)); geoMarks(); draw(); }
function geoMarks() { const sl = $('atlas-morph-t'); if (sl) sl.value = String(geo.t);
  const at = geo.morph ? geo.to : geo.t;   // the stop it is at, or heading to; none while the slider sits between them
  document.querySelectorAll('#atlas-morph button').forEach((b) => { const on = Math.abs(+b.dataset.t - at) < 0.02; if (b.getAttribute('aria-pressed') !== String(on)) b.setAttribute('aria-pressed', String(on)); }); }
// the morph between the stops, eased (1.2 s for the whole way); at once with reduced motion
function geoPlay(to) {   // animate to t = to (0 the true map, 0.5 moderate, 1 full); with no target, to the next stop (off, moderate, full, off …)
  if (to == null) { const at = geo.morph ? geo.to : geo.t, stops = geo.mod ? [0, 0.5, 1] : [0, 1]; to = stops.find((v) => v > at + 0.02) ?? 0; }
  geoStop(); if (noMotion()) { geoSetT(to); return; }
  const a = geo.t, ms = 1200 * Math.max(0.25, Math.abs(to - a)), t0 = performance.now(), step = (now) => { const p = Math.min(1, (now - t0) / ms); if (p >= 1) { geoStop(); geoSetT(to); return; } geo.raf = requestAnimationFrame(step); geoSetT(a + (to - a) * easeIO(p)); };
  geo.morph = true; geo.to = to; geo.raf = requestAnimationFrame(step); }
// the view of the geography: the whole map, the lens on the biggest place
// the view in the address (#v=lat,lon,deg, written by the pills module): until the visitor first touches the map, every fit of the geography lands
// on it, so a deep link is not undone by a fit that comes later in the load (seen 2026-11-30: the page sometimes opened on Germany instead)
const geoHashView = () => { const m = /(?:^#|&)v=(-?[\d.]+),(-?[\d.]+),([\d.]+)/.exec(location.hash); if (!m) return null; const lat = +m[1], lon = +m[2], deg = +m[3];
  if (![lat, lon, deg].every(Number.isFinite) || deg <= 0) return null; const F = geoFrame(), r = Math.max(-85, Math.min(85, lat)) * Math.PI / 180, wx = (lon + 180) / 360, wy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
  return { s: Math.max(1, Math.min(maxZoom(), 360 * W / (F.p * deg))), cx: 0.5 + (wx - F.mx) * F.p / BW, cy: 0.5 + (wy - F.my) * F.p / BH }; };
let geoTouched = false; ['pointerdown', 'wheel', 'keydown'].forEach((ev) => mount.addEventListener(ev, () => { geoTouched = true; }, { once: true, passive: true }));
function fitGeo() { if (geoUni() && !geoTouched) { const hv = geoHashView(); if (hv) { st.z = hv; const big = lay().ents.filter((e) => e.place).sort((a, b) => b.n - a.n)[0]; st.lens = big ? { x: big.x, y: big.y } : { x: 0.5, y: 0.5 }; return; } }
  if (geoUni()) { const sc = cfg.scopes[st.scope], sid = sc && GEO.scopes[sc.id] ? sc.id : geoLevels().slice(-1)[0]; if (sid) st.z = geoBoxZ(sid); }   // one map: the Where scope is a preset view
  const Lg = lay(), big = Lg.ents.filter((e) => e.place).sort((a, b) => b.n - a.n)[0]; if (!geoUni()) st.z = { s: 1, cx: 0.5, cy: 0.5 }; st.lens = big ? { x: big.x, y: big.y } : { x: 0.5, y: 0.5 }; }

// the logos of the larger companies on the geography (Both and Companies views, zoomed in): up to a cap that grows with the zoom, the one with most open roles first,
// none over another; a click opens the company's card
let logoLayer = null; const logoEls = new Map();
function placeLogos(list) {
  if (!logoLayer && !list) return;   // nothing was ever placed: no layer, no image request
  if (!logoLayer) { logoLayer = document.createElement('div'); logoLayer.className = 'atlas-logos'; stage.appendChild(logoLayer); }
  const keep = new Set(), Ly = lay();
  if (list && list.length && st.mode === 'geo') {
    const deg = geoDeg(), cap = deg < 0.3 ? 26 : deg < 0.8 ? 16 : 9, cr = cv.getBoundingClientRect(), sr = stage.getBoundingClientRect(), f = cr.width / W, ox = cr.left - sr.left - stage.clientLeft, oy = cr.top - sr.top - stage.clientTop, boxes = [];
    for (const c of list.slice().sort((a, b) => b.n - a.n)) { if (keep.size >= cap) break; const e = Ly.ents[c.k]; if (!e || !e.slug) continue; const x = c.x * f + ox, y = c.y * f + oy;
      if (c.x < 18 || c.y < 18 || c.x > W - 18 || c.y > H - 18 || (c.x > W - 60 && c.y < 190)) continue;   // inside the map, clear of the zoom buttons
      if (boxes.some((q) => Math.abs(q[0] - x) < 32 && Math.abs(q[1] - y) < 32)) continue; boxes.push([x, y]);
      const ent = coIdx && coIdx[e.slug]; if (!ent || !ent[1]) continue;   // a real logo image only: no initials badge
      let el = logoEls.get(e.slug); if (!el) { el = document.createElement('button'); el.type = 'button'; el.className = 'atlas-lg'; const src = ent[1].startsWith('/') ? ent[1] : '/' + ent[1]; el.innerHTML = `<span class="atlas-co-logo" aria-hidden="true"><img src="${esc(src)}" alt="" loading="lazy" decoding="async"></span>`; el.querySelector('img').addEventListener('error', () => { el.remove(); logoEls.delete(e.slug); }); el.title = e.name; el.setAttribute('aria-label', e.name);
        el.addEventListener('click', (ev) => { ev.stopPropagation(); const L2 = lay(), k = L2.ents.findIndex((q) => q.slug === e.slug); if (k >= 0) { showPop(k); draw(); } }); logoEls.set(e.slug, el); logoLayer.appendChild(el); }
      const dmk = domOf(e); el.style.borderColor = dmk ? TK.domain[dmk] : '#8A929B';   // the ring in the domain colour
      el.style.transform = `translate(${Math.round(x - 15)}px,${Math.round(y - 15)}px)`; el.hidden = false; keep.add(e.slug); } }
  for (const [slug, el] of logoEls) if (!keep.has(slug)) el.hidden = true;
}
// the representative roles of every neighbourhood cost about 250 ms to rank (a dot product of every role with its neighbourhood's centre) and were first
// needed in the middle of the first deep zoom: they are ranked once, in an idle moment after a draw, and kept (see roleRounds)
const WMC = document.createElement('canvas').getContext('2d');
function warmMeasure(rs) {   // the widths of the first role labels of every neighbourhood (see labelSize), measured at the same idle moment, 60 ms at most
  const t0 = performance.now(), one = (s) => { const mk = 'italic 400|' + s; if (s && !MEASURE.has(mk)) { WMC.font = 'italic 400 100px system-ui, sans-serif'; MEASURE.set(mk, WMC.measureText(s).width); } };
  for (const row of rs) { if (performance.now() - t0 > 60) break; const title = cleanTitle(row[1]); if (!title) continue; for (const s of wrapText(title, 26, 2)) one(s); one(`(${cutWords(coInLabel(row[2]), 28)})`); }
}
let titleMs = 120, titlesCut = false, titlesTimer = 0;   // the role-title pass stops after titleMs; when that cut it short, one more draw with 700 ms follows in an idle moment, so a slow device fills the titles in
let rrTimer = 0;
function warmRR(Ly) { clearTimeout(rrTimer); rrTimer = setTimeout(() => { const run = () => { try { if (st.mode === 'roles' && lay() === Ly && !iact) { const lw = linkWeights(Ly), lists = roleRounds(Ly, lw); warmMeasure(lists.map((l) => l.slice(0, 4)).flat().map((k) => rows[Ly.ents[k].idx[0]])); } } catch (e) { /* the draw ranks them itself */ } }; if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 }); else run(); }, 700); }
function draw() {
  syncPills();
  if ($('atlas-colorby-ctl')) $('atlas-colorby-ctl').hidden = st.mode !== 'companies';
  if ($('atlas-look-ctl')) $('atlas-look-ctl').hidden = st.mode === 'geo';   // the geography has its own look
  if ($('atlas-cocol-ctl')) $('atlas-cocol-ctl').hidden = st.mode !== 'geo' || !CT || (PILLS.on && geo.view === 'areas') || geo.view === 'dense';   // the dense view colours by domain (the token palette), no choice
  sizeCanvas();
  if (anim && anim.setting) { prepare(THEMES[themeFor()]); return; }   // a change of view is setting the view: its frames come from the bitmaps (see viewChange)
  if (anim && anim.light) { tweenDraw(); return; }
  if (iact && base && base.z && !geo.morph) { g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.clearRect(0, 0, cv.width, cv.height); g.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0); blit(base, 1); return; }
  const T = THEMES[themeFor()], P = prepare(T), ff = Math.min(3, Math.max(1, Math.sqrt(st.z.s))), res = paintAny(g, P, { screen: true, names: 'few', ff, ts: 1, keep: !geo.morph, noLabels: geo.morph }), Ly = P.Ly;
  const unitEn = P.roles ? 'roles' : 'companies', unitDe = P.roles ? 'Stellen' : 'Firmen', showTaste = P.showTaste;
  stage.classList.toggle('geo-both', false); stage.classList.toggle('geo-dense', !!P.geo && geoUni() && geo.view === 'dense'); placeLogos(null);   // no logo or initials discs on the map (owner 2026-12-02): every company is a dot; logos stay in the lists and cards
  if (TL) tlShow(); geoBar(); buildHit(Ly); renderBanner(); if (sel && (sel.ly !== Ly || !vis[sel.k] || (Ly.ents[sel.k].hidden && !st.all))) hidePop();
  if (sel) { const e = Ly.ents[sel.k], X = sx(e.x), Y = sy(e.y); if (X < 0 || Y < 0 || X > W || Y > H) hidePop(); else placePop(X, Y); }
  const strip = $('atlas-strip'); if (strip) { strip.hidden = !P.geo || !geoUni(); if (P.geo && geoUni() && !geo.morph) strip.innerHTML = paStrip(); }
  if (P.geo && !mount.classList.contains('geo-ready')) mount.classList.add('geo-ready');
  pillsTick(!!P.geo);
  if (P.geo) { if (!geo.morph) { geoScopeSync(); syncPills(); $('atlas-status').innerHTML = geoStatus(res, P); riverNames(); } return; }
  const fr = P.fresh, legend = P.roles && fr.t + fr.w + fr.m ?`  ✦ ${L('new', 'neu')}: ${L('today', 'heute')} ${fr.t} · ${L('last 7 days', 'letzte 7 Tage')} ${fr.w} · ${L('last 30 days', 'letzte 30 Tage')} ${fr.m}` : '';
  emit('draw', { mode: st.mode });
  if (P.roles && !iact) warmRR(P.Ly);
  if (titlesCut) { titlesCut = false; clearTimeout(titlesTimer); titlesTimer = setTimeout(() => { if (iact || st.mode !== 'roles' || anim) return; titleMs = 700; try { draw(); } finally { titleMs = 120; titlesCut = false; } }, 120); }
  $('atlas-status').innerHTML = L(`${res.shown.toLocaleString()} ${unitEn} shown${P.roles && Ly.placed ? ` (${Ly.placed} newer roles placed next to their nearest neighbours)` : ''}. Colours are regions of closely linked ${unitEn}; lines join neighbourhoods that share many links. Drag the dashed lens to sample an area, drag elsewhere to move the map, zoom with + and − or the mouse wheel.${showTaste ? '  Brightness shows how well an area fits your profile; with little to go on the contrast is low.' : ''}`,
    `${res.shown.toLocaleString('de-DE')} ${unitDe} gezeigt${P.roles && Ly.placed ? ` (${Ly.placed} neuere Stellen neben ihren nächsten Nachbarn platziert)` : ''}. Farben sind Regionen eng verbundener ${unitDe}; Linien verbinden Nachbarschaften mit vielen gemeinsamen Verbindungen. Die gestrichelte Lupe ziehen, um einen Bereich zu sehen, daneben ziehen, um die Karte zu verschieben, mit + und − oder dem Mausrad zoomen.${showTaste ? '  Die Helligkeit zeigt, wie gut ein Bereich zu Ihrem Profil passt; solange wenig bekannt ist, ist der Kontrast gering.' : ''}`) + legend;
}
// ---- motion. A change of view (fit, zoom, reset, scope, field, mode) is shown as two bitmaps: the frame before and the frame after, each
// drawn once without labels (snapshot). Over 300 ms the new one fades in over the old; over 420 ms the zoom tweens (a frame of the tween
// only draws the two bitmaps under the current transform). At the end the full draw with its labels. Reduced motion: at once. setView
// (the export) never animates.
const MOTION = { view: 420, fade: 300 }, noMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeIO = (p) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
function stopAnim() { geoStop(); if (!anim) return; cancelAnimationFrame(animRaf); if (anim.z1) st.z = { ...anim.z1 }; anim = null; }
// the frame as it is at zoom z: the field and the points (no labels), on a canvas of the stage's pixel size; the state is the current one
function snapshot(z) { const c = document.createElement('canvas'), keep = { ...st.z }; c.width = cv.width; c.height = cv.height; const x = c.getContext('2d');
  st.z = { ...z }; x.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0);
  try { const T = THEMES[themeFor()], P = prepare(T); paintAny(x, P, { screen: true, names: 'few', ff: Math.min(3, Math.max(1, Math.sqrt(z.s))), ts: 1, noLabels: true }); }
  finally { st.z = keep; }
  return { c, z: { ...z } }; }
// set() changes the view and the filters (its redraws only prepare, the frames come from the bitmaps); then the zoom tweens from the view
// before to the new one, and the two frames cross-fade
// the filters that decide the points: a change of them needs the frame after (a zoom alone does not)
const stateKey = () => [st.mode, st.scope, [...st.fields].sort().join(), layers.roles];
function viewChange(set) {
  const z0 = { ...st.z }, wasAnim = !!anim; stopAnim(); st.z = z0;
  if (noMotion()) { set(); return; }
  // the frame before: the last full frame when it is at this zoom (no new render), else rendered now
  const old = !wasAnim && base && base.z.s === z0.s && base.z.cx === z0.cx && base.z.cy === z0.cy ? base : snapshot(z0), k0 = stateKey();
  anim = { setting: true, z0, z1: null, old, nw: null, t0: 0, f: 0, light: true };
  set(); anim.z1 = { ...st.z }; if (stateKey().some((v, i) => v !== k0[i])) anim.nw = snapshot(anim.z1); st.z = { ...z0 };
  anim.setting = false; anim.t0 = performance.now(); animRaf = requestAnimationFrame(tweenStep); draw();
}
function tweenStep(now) {
  const A = anim; if (!A || A.setting) return;
  const t = now - A.t0, p = Math.min(1, t / MOTION.view), e = easeIO(p);
  st.z = { s: A.z0.s * (A.z1.s / A.z0.s) ** e, cx: A.z0.cx + (A.z1.cx - A.z0.cx) * e, cy: A.z0.cy + (A.z1.cy - A.z0.cy) * e };
  A.f = Math.min(1, t / MOTION.fade); A.light = p < 1;
  if (!A.light) { anim = null; st.z = { ...A.z1 }; draw(); return; }
  draw(); animRaf = requestAnimationFrame(tweenStep);
}
// a frame of the tween: the old bitmap, then the new one fading in over it, each under the current view (a bitmap made at zoom q is drawn
// at the scale and the offset that take its zoom and centre to the current ones)
function tweenDraw() { const A = anim; g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.clearRect(0, 0, cv.width, cv.height); g.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0);
  blit(A.old, 1); if (A.nw && A.f > 0) blit(A.nw, A.f); g.globalAlpha = 1; emit('draw', { mode: st.mode, tween: true }); }
function blit(S, alpha) { const a = st.z.s / S.z.s, ox = W / 2 * (1 - a) + (S.z.cx - st.z.cx) * st.z.s * BW, oy = H / 2 * (1 - a) + (S.z.cy - st.z.cy) * st.z.s * BH;
  g.globalAlpha = alpha; g.imageSmoothingEnabled = true; g.drawImage(S.c, ox, oy, a * W, a * H); }
// ---- the print preset: renderImage({ preset: 'print', ... }) draws a still for a printed page (a PDF figure about 17 cm wide) with its own painter,
// so the screen's drawing is not touched. What it does, and why:
//   - dots: small round dots whose alpha falls with the local density (dense cores stay translucent, the sparsest outliers fade); no stars, halos or glow
//   - colour: the 16 job families only, one fixed colour per family in both themes (PRINT_FAMILIES, checked for colour-blind separation between families
//     that touch on the map); a light wash of the dominant family per cell (never a mixed hue), and one outline per family around its main area
//   - outskirts: the wash covers the whole image (margin included) with a zero-padded blur; a soft vignette fades the edge into the background
//   - labels: two tiers sized in points for the print width: family names (bold, 5.5-6.5 pt, halo) and a few major groups (5 pt) that do not repeat their
//     family's name. No role titles, no duplicates, no overlaps (every placed box is in lastRender().labels, with lastRender().checks)
//   - tracked vs in scope (inScope): roles outside it are slate grey over a faint grey outline of the whole cloud; on the company map a company with
//     in-scope roles is coloured, one with only other roles grey, a watched one (the layout's zero_roles) a small ring
//   - the role map always shows the whole anchored layout; the company map is cropped to its hiring firms (2nd-98th percentile)
//   - geography: a country's shade and number are all its open roles; a country drawn by states (Germany) keeps its shade as the centre and its states
//     vary by their roles with an exact site; hub bubbles (roles with an exact site within 40 km) named after the city with most roles and their count;
//     a footnote that reconciles every number with the total
//   - a key at the bottom with the counts of what was drawn (never typed in)
// Options (besides scale, default 4; theme 'light' | 'neon'; frame [w, h], the logical size, whose aspect is the image's):
//   inScope    Set or array of the in-scope role ids, or 'all' (every role is: the public board). Without it the key gives plain counts.
//   wash       the family wash's strength (default per theme); 0 leaves it out
//   contours   0, 1 or 2 outlines per family (default 1; none on the company map)
//   labels     the number of second-tier labels (default 12 groups on the role map, 16 companies on the company map)
//   crop       false: the company map shows the page's view instead of the hiring firms' core
//   focus      company map: a company's slug: the narrative, it and its focusN (default 9) closest in-scope companies (company vectors, as the page's
//              similar-companies link) with arcs and their open in-scope roles, the rest muted, zoomed to them
//   geoCam     geography: { lon, lat, deg[, rivers] } the view (deg: its width in degrees of longitude); default the scope's own fit; rivers off
//   hubs       geography: the number of hub bubbles (default 9); countries: the most country labels (default 10)
//   ptWidth    the printed width in points the type is sized for (default 482, 17 cm)
//   key        false leaves the key out
// The export harness (outside this repo) passes inScope from the data folder's side/posting-meta.json member column.
const PRINT_FONT = "Inter, 'Inter Display', 'Hanken Grotesk', system-ui, sans-serif";
const PRINT_THEMES = {
  light: { dark: false, bg: '#ffffff', ink: '#161a22', sub: '#3b4250', halo: '#ffffff', grey: [148, 163, 184], ring: [120, 126, 138], wash: 0.62, washOp: 'multiply', vignette: 0.9, arc: '#161a22', hub: '#e8590c', border: 'rgba(22,26,34,0.62)' },
  neon: { dark: true, bg: '#0b0d13', ink: '#f3f5fa', sub: '#c6ccd8', halo: '#0b0d13', grey: [120, 130, 150], ring: [130, 137, 152], wash: 0.42, washOp: 'screen', vignette: 0.95, arc: '#f3f5fa', hub: '#ff8a3d', border: 'rgba(243,245,250,0.6)' },
};
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
// a family's colour by its region (the region's English name; an unknown name: a hue of the plain wheel)
function printRgb(Ly, c1, T) { const r = Ly.regions[c1], nm = r && r.label ? r.label[0] : '', f = PRINT_FAMILIES[nm]; if (f) return hexRgb(f[T.dark ? 1 : 0]);
  return oklch(T.dark ? 0.74 : 0.58, 0.12, (c1 * 137.508) % 360); }
const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
// a separable Gaussian with zero padding (outside the grid counts as empty, so a density near the edge thins out instead of being renormalised)
function blur0(A, GW, GH, sg) { const r = Math.ceil(3 * sg), k = new Float32Array(2 * r + 1); let ks = 0; for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-i * i / (2 * sg * sg)); ks += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= ks; const t = new Float32Array(A.length);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let s = 0; for (let j = Math.max(0, x - r); j <= Math.min(GW - 1, x + r); j++) s += A[y * GW + j] * k[j - x + r]; t[y * GW + x] = s; }
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let s = 0; for (let j = Math.max(0, y - r); j <= Math.min(GH - 1, y + r); j++) s += t[j * GW + x] * k[j - y + r]; A[y * GW + x] = s; } }
// marching squares: the segments of the iso-line at `lev` on a grid (cell corners at integer coordinates)
function isoSegs(G, GW, GH, lev) { const out = [], at = (x, y) => G[y * GW + x], ip = (a, b) => (lev - a) / (b - a);
  for (let y = 0; y < GH - 1; y++) for (let x = 0; x < GW - 1; x++) { const a = at(x, y), b = at(x + 1, y), c = at(x + 1, y + 1), d = at(x, y + 1);
    const m = (a >= lev ? 8 : 0) | (b >= lev ? 4 : 0) | (c >= lev ? 2 : 0) | (d >= lev ? 1 : 0); if (m === 0 || m === 15) continue;
    const T = [x + ip(a, b), y], R = [x + 1, y + ip(b, c)], B = [x + ip(d, c), y + 1], L = [x, y + ip(a, d)];
    const S = { 1: [L, B], 2: [B, R], 3: [L, R], 4: [T, R], 5: [L, T, B, R], 6: [T, B], 7: [L, T], 8: [L, T], 9: [T, B], 10: [T, R, L, B], 11: [T, R], 12: [L, R], 13: [B, R], 14: [L, B] }[m];
    for (let i = 0; i < S.length; i += 2) out.push(S[i][0], S[i][1], S[i + 1][0], S[i + 1][1]); }
  return out; }
// the print labels: placed in order, each at the first candidate whose box (with a margin) is free and inside the image; returns the box or null
function printLabeller(ctx, ext, PT) {
  const boxes = [], placed = [];
  const fsAt = (lab, i) => (i && lab.sub ? lab.sub * lab.fs : lab.fs), wAt = (lab, i) => (i && lab.sub ? 500 : lab.weight);
  const measure = (lab) => { let w = 0, h = 0; lab.lines.forEach((t, i) => { ctx.font = `${wAt(lab, i)} ${fsAt(lab, i)}px ${PRINT_FONT}`; w = Math.max(w, ctx.measureText(t).width); h += fsAt(lab, i) * 1.12; }); return [w, h]; };
  const free = (b, pad, padX = pad) => b[0] >= ext[0] + 2 * PT && b[1] >= ext[1] + 2 * PT && b[2] <= ext[2] - 2 * PT && b[3] <= ext[3] - 2 * PT && boxes.every((q) => b[2] + padX < q[0] || b[0] - padX > q[2] || b[3] + pad < q[1] || b[1] - pad > q[3]);
  // lab: { lines, fs, weight, color, halo, haloW, alpha, cands: [[x, y, align]], pad, tier, dot }; align: 'center' | 'left' (box starts at x) | 'right'
  // lab.auto: the ink follows what lies under the label (a light text with a dark halo on a dark area): the image's pixel at the box centre
  const lumAt = (x, y) => { const m = ctx.getTransform(), px = Math.round(m.a * x + m.e), py = Math.round(m.d * y + m.f); if (px < 0 || py < 0 || px >= ctx.canvas.width || py >= ctx.canvas.height) return 1;
    const d = ctx.getImageData(px, py, 1, 1).data; return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255; };
  function put(lab) { const [w, h] = measure(lab);
    for (const [x, y, al, lead] of lab.cands) { const x0 = al === 'left' ? x : al === 'right' ? x - w : x - w / 2, b = [x0, y - h / 2, x0 + w, y + h / 2];
      if (!free(b, lab.pad ?? 1.5 * PT, lab.padX ?? lab.pad ?? 1.5 * PT)) continue;
      boxes.push(b); if (lab.auto) { const l = lumAt((b[0] + b[2]) / 2, (b[1] + b[3]) / 2); if (l < 0.42) lab = { ...lab, color: '#ffffff', halo: 'rgba(8,20,45,0.85)' }; else if (l > 0.55) lab = { ...lab, color: '#101826', halo: 'rgba(255,255,255,0.85)' }; }   // the ink against what lies under it ctx.save();
      if (lead) { const ex = Math.max(b[0], Math.min(lead[0], b[2])), ey = Math.max(b[1], Math.min(lead[1], b[3])), d = Math.hypot(ex - lead[0], ey - lead[1]), r0 = lead[2] || 0;   // a leader line from the point's edge to the label's
        if (d > r0 + 0.5 * PT) { ctx.globalAlpha = 0.85; ctx.strokeStyle = lab.color; ctx.lineWidth = 0.45 * PT; ctx.beginPath(); ctx.moveTo(lead[0] + (ex - lead[0]) * r0 / d, lead[1] + (ey - lead[1]) * r0 / d); ctx.lineTo(ex, ey); ctx.stroke(); } } ctx.font = `${lab.weight} ${lab.fs}px ${PRINT_FONT}`; ctx.textBaseline = 'middle'; ctx.textAlign = al; ctx.lineJoin = 'round'; ctx.globalAlpha = lab.alpha ?? 1;
      let yy = b[1]; lab.lines.forEach((t, i) => { const f = fsAt(lab, i), ty = yy + f * 0.56; yy += f * 1.12; ctx.font = `${wAt(lab, i)} ${f}px ${PRINT_FONT}`; if (lab.haloW) { ctx.strokeStyle = lab.halo; ctx.lineWidth = lab.haloW * f / lab.fs; ctx.strokeText(t, x, ty); } ctx.fillStyle = lab.color; ctx.fillText(t, x, ty); });
      ctx.restore(); placed.push({ t: lab.lines.join(' '), box: b.map((v) => Math.round(v * 10) / 10), pt: Math.round(Math.min(...lab.lines.map((_, i) => fsAt(lab, i))) / PT * 10) / 10, tier: lab.tier }); return b; }
    return null; }
  return { put, boxes, placed, reserve: (b) => boxes.push(b) };
}
// the label candidates around a point: on it, then above, below, right, left (o: the offset)
// candidates farther out, each with a leader line back to the point (r0: the point's radius): 16 directions at growing distances
const leaderCands = (x, y, r0, dists) => { const out = []; for (const d of dists) for (let q = 0; q < 16; q++) { const a = q * Math.PI / 8, cx = Math.cos(a), cy = Math.sin(a), X = x + cx * d, Y = y + cy * d; out.push([X, Y, cx > 0.3 ? 'left' : cx < -0.3 ? 'right' : 'center', [x, y, r0]]); } return out; };
const aroundPt = (x, y, o, h) => [[x, y, 'center'], [x, y - o - h / 2, 'center'], [x, y + o + h / 2, 'center'], [x + o, y, 'left'], [x - o, y, 'right'], [x + o, y - o, 'left'], [x - o, y - o, 'right'], [x + o, y + o, 'left'], [x - o, y + o, 'right']];
// a group's main patch on screen: the densest 3 x 3 window of its points on a coarse grid, at the mean of the points in it
function mainPatch(pts, W0, H0) { if (!pts.length) return null; const GW = 36, GH = Math.max(8, Math.round(36 * H0 / W0)), c = new Float32Array(GW * GH), sxA = new Float32Array(GW * GH), syA = new Float32Array(GW * GH);
  for (const [x, y] of pts) { const gx = Math.max(0, Math.min(GW - 1, Math.floor(x / W0 * GW))), gy = Math.max(0, Math.min(GH - 1, Math.floor(y / H0 * GH))), q = gy * GW + gx; c[q]++; sxA[q] += x; syA[q] += y; }
  let best = -1, bq = [0, 0]; for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < GW && yy < GH) s += c[yy * GW + xx]; } if (s > best) { best = s; bq = [x, y]; } }
  let n = 0, X = 0, Y = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = bq[0] + dx, yy = bq[1] + dy; if (xx < 0 || yy < 0 || xx >= GW || yy >= GH) continue; const q = yy * GW + xx; n += c[q]; X += sxA[q]; Y += syA[q]; }
  return n ? [X / n, Y / n, best] : null; }
// the display name of a company for a print label: shortName, and the board's own suffixes out ("(softgarden)", "[External]", "(personio)" ...)
const PRINT_CAPS = /^(asml|mbda|ohb|mda|tkms|gmv|saab|knds|ses|esa|iceye|dlr|cnes|rfa)$/i;   // board names that came title-cased from an ATS ("Asml (workday)"): their own capitals
const printCoName = (nm) => { const t = shortName(String(nm || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+aktiebolag\s*$/i, '').replace(/\s+S\.?\s?A\.?$/i, '').replace(/\s+/g, ' ').trim()); return PRINT_CAPS.test(t) ? t.toUpperCase() : t; };   // every bracket out: "(Workday, all sites)", "[External]", "(softgarden)"
// the wash: per family a density grid over the whole image (ext, logical units), blurred with zero padding; each cell takes the colour of its dominant family
// (sharpened weights, so borders are soft but never a mixed hue) at an alpha that rises gently with the total density. Returns the grids (for contours).
function printWash(ctx, items, ext, T, o) {
  const fam = new Map(); for (const it of items) { if (!fam.has(it.f)) fam.set(it.f, fam.size); }
  const ew = ext[2] - ext[0], eh = ext[3] - ext[1], GW = 220, GH = Math.max(40, Math.round(220 * eh / ew)), nf = fam.size, G = Array.from({ length: nf }, () => new Float32Array(GW * GH));
  for (const it of items) { const gx = Math.floor((it.x - ext[0]) / ew * GW), gy = Math.floor((it.y - ext[1]) / eh * GH); if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) continue; G[fam.get(it.f)][gy * GW + gx] += it.w; }
  const sg = o.sigma * GW / ew; for (const A of G) blur0(A, GW, GH, sg);
  const tot = new Float32Array(GW * GH); for (const A of G) for (let q = 0; q < tot.length; q++) tot[q] += A[q];
  const nz = [...tot].filter((x) => x > 1e-6).sort((a, b) => a - b), q95 = nz.length ? nz[Math.floor(nz.length * 0.95)] : 1;
  const rgbOf = [...fam.keys()].map((f) => o.rgb(f));
  if (o.strength > 0) { const small = document.createElement('canvas'); small.width = GW; small.height = GH; const sgc = small.getContext('2d'), img = sgc.createImageData(GW, GH);
    for (let q = 0; q < tot.length; q++) { if (tot[q] < 1e-6) continue; let r = 0, g = 0, b = 0, ws = 0;
      for (let f = 0; f < nf; f++) { const w = (G[f][q] / tot[q]) ** 6; if (w < 1e-4) continue; r += rgbOf[f][0] * w; g += rgbOf[f][1] * w; b += rgbOf[f][2] * w; ws += w; }
      const d = tot[q] / q95, cov = (1 - Math.exp(-2.4 * d)) ** 1.25;
      img.data[q * 4] = r / ws; img.data[q * 4 + 1] = g / ws; img.data[q * 4 + 2] = b / ws; img.data[q * 4 + 3] = Math.round(255 * o.strength * cov); }
    sgc.putImageData(img, 0, 0); ctx.save(); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.globalCompositeOperation = T.washOp; ctx.drawImage(small, ext[0], ext[1], ew, eh); ctx.restore(); }
  // the contour: per family ONE soft outline, around its largest connected area above 35 % (and 15 %, contours 2) of its own smoothed peak; the
  // smaller islands of a family get none (they would read as scattered, arbitrary rings)
  if (o.contours > 0) { ctx.save(); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    [...fam.keys()].forEach((f, i) => { const A2 = Float32Array.from(G[i]); blur0(A2, GW, GH, sg * 1.6); let mx = 0; for (const v of A2) mx = Math.max(mx, v); if (!(mx > 0)) return;
      for (const [lev0, a] of (o.contours > 1 ? [[0.35, 0.7], [0.15, 0.4]] : [[0.35, 0.7]])) { const lev = lev0 * mx, lab = new Int32Array(GW * GH).fill(-1); let best = -1, bestN = 0, nc = 0;
        for (let q0 = 0; q0 < lab.length; q0++) { if (lab[q0] >= 0 || A2[q0] < lev) continue; const stack = [q0]; lab[q0] = nc; let n = 0;   // the connected areas above the level (4-neighbours)
          while (stack.length) { const q = stack.pop(); n++; const x = q % GW, y = (q - x) / GW; for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= GW || yy >= GH) continue; const r = yy * GW + xx; if (lab[r] < 0 && A2[r] >= lev) { lab[r] = nc; stack.push(r); } } }
          if (n > bestN) { bestN = n; best = nc; } nc++; }
        if (best < 0 || bestN < 12) continue; let mIn = 0, mAll = 0; for (let q = 0; q < A2.length; q++) { mAll += A2[q]; if (lab[q] === best) mIn += A2[q]; } if (mIn < 0.25 * mAll) continue;   // the outline must hold a quarter of the family
        const B = Float32Array.from(A2); for (let q = 0; q < B.length; q++) if (lab[q] >= 0 && lab[q] !== best) B[q] = 0.5 * lev;
        const s = isoSegs(B, GW, GH, lev); if (!s.length) continue; const p = new Path2D();
        for (let k = 0; k < s.length; k += 4) { p.moveTo(ext[0] + s[k] / GW * ew, ext[1] + s[k + 1] / GH * eh); p.lineTo(ext[0] + s[k + 2] / GW * ew, ext[1] + s[k + 3] / GH * eh); }
        const c = rgbOf[i]; ctx.strokeStyle = `rgb(${c[0]},${c[1]},${c[2]})`; ctx.globalAlpha = a; ctx.lineWidth = o.lineW; ctx.stroke(p); } });
    ctx.restore(); }
  return { G, GW, GH, tot, q95, ext };
}
// the local density at a point from the wash's total grid, against a typical occupied cell (1 = typical)
const washDens = (WG, x, y, typ) => { const gx = Math.floor((x - WG.ext[0]) / (WG.ext[2] - WG.ext[0]) * WG.GW), gy = Math.floor((y - WG.ext[1]) / (WG.ext[3] - WG.ext[1]) * WG.GH); if (gx < 0 || gy < 0 || gx >= WG.GW || gy >= WG.GH) return 0; return WG.tot[gy * WG.GW + gx] / typ; };
// the roles and the companies maps for print. P: prepare(); o: { T (PRINT_THEMES), ext, PT, inScope (Set | 'all' | null), xp (the options) }
function paintPrint(ctx, P, o) {
  const { Ly, roles } = P, { T, ext, PT, xp } = o, all = o.inScope === 'all', inS = (id) => all || !o.inScope || o.inScope.has(id), counts = {};
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1; ctx.fillStyle = T.bg; ctx.fillRect(ext[0], ext[1], ext[2] - ext[0], ext[3] - ext[1]);
  const famRgb = (c1) => printRgb(Ly, c1, T), rgbS = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`, focus = !roles && xp.focus ? coBy.get(xp.focus) : null;
  // the entities, split: roles in scope / tracked only; companies in scope (with their in-scope roles) / hiring outside scope only / watched with none
  const ins = [], outs = [], rings = [], inN = new Map();
  Ly.ents.forEach((e, k) => { if (!vis[k] || (e.hidden && !st.all)) return; const X0 = sx(e.x), Y0 = sy(e.y);
    if (roles) { (inS(e.id) ? ins : outs).push({ k, e, x: X0, y: Y0 }); return; }
    const vr = visibleRoles(e), n = vr.filter((i) => inS(rows[i][0])).length; inN.set(k, n);
    const zr = LAY.companies.zero_roles; if (zr ? zr[k] === 1 : !e.idx.length) rings.push({ k, e, x: X0, y: Y0 }); else if (n > 0)   // watched: the layout's zero_roles flag (the manifest's companies_without_roles_tracked)
     ins.push({ k, e, x: X0, y: Y0, n }); else outs.push({ k, e, x: X0, y: Y0 }); });
  // the narrative: the focus company and its closest in-scope companies (cosine of the company vectors, as the page's similar-companies link)
  let near = null; if (focus) { const fe = focus, byE = new Map(ins.map((it) => [it.e, it])); near = (xp.near || []).map(([s, e]) => [s, byE.get(e)]).filter((x) => x[1]); counts.focus = { slug: fe.slug, name: printCoName(fe.name), near: near.map(([s, it]) => [it.e.slug, Math.round(s * 1000) / 1000]) }; }
  const lit = near ? new Set([focus.slug, ...near.map(([, it]) => it.e.slug)]) : null;
  // the wash from the in-scope points (companies weigh a little more with their roles); muted under a narrative
  // roles with a tracked-only part: a faint grey silhouette of every tracked role first, so the whole cloud reads as one shape
  if (roles && outs.length && !lit) printWash(ctx, [...ins, ...outs].map((it) => ({ x: it.x, y: it.y, f: -1, w: 1 })), ext, T, { strength: T.dark ? 0.12 : 0.16, contours: 0, sigma: 12, lineW: 0, rgb: () => T.grey });
  const washItems = ins.map((it) => ({ x: it.x, y: it.y, f: it.e.c1, w: roles ? 1 : 1 + 0.25 * Math.sqrt(it.n) }));
  const WG = printWash(ctx, washItems, ext, T, { strength: lit ? 0 : xp.wash ?? T.wash, contours: lit || !roles ? 0 : xp.contours ?? 1, sigma: roles ? 10 : 14, lineW: 0.45 * PT, rgb: famRgb });
  const occ = [...WG.tot].filter((x) => x > 1e-6).sort((a, b) => a - b), typ = occ.length ? occ[Math.floor(occ.length / 2)] : 1;
  // dot alpha: falls with the local density (d: against a typical occupied cell) so cores stay translucent; the sparsest outliers fade
  const aOf = (x, y, a0, lo) => { const d = washDens(WG, x, y, typ); return Math.max(lo, Math.min(a0, a0 / Math.max(1, d) ** 0.45)) * (0.4 + 0.6 * smooth(0.02, 0.3, d)); };
  const R = (roles ? 0.5 : 0.62) * PT;   // a role's dot: 1 pt across; a company's smallest dot
  if (roles) {
    // tracked only: grey, first, fainter; in scope: the family colour, one path per colour and alpha step
    const bucket = new Map(), add = (key, rgb, a, x, y, r) => { let b = bucket.get(key); if (!b) bucket.set(key, b = { rgb, a, p: new Path2D() }); b.p.moveTo(x + r, y); b.p.arc(x, y, r, 0, 7); };
    for (const it of outs) { const a = aOf(it.x, it.y, 0.42, 0.3) * (lit ? 0.5 : 1), q = Math.round(a * 24); if (q) add('g' + q, T.grey, q / 24, it.x, it.y, R * 1.15); }
    for (const b of bucket.values()) { ctx.globalAlpha = b.a; ctx.fillStyle = rgbS(b.rgb); ctx.fill(b.p); } bucket.clear();
    for (const it of ins) { const a = aOf(it.x, it.y, 1, 0.38), q = Math.round(a * 24); if (q) add(it.e.c1 + '|' + q, famRgb(it.e.c1), q / 24, it.x, it.y, R); }
    for (const b of bucket.values()) { ctx.globalAlpha = b.a; ctx.fillStyle = rgbS(b.rgb); ctx.fill(b.p); }
    counts.tracked = ins.length + outs.length; counts.inScope = ins.length;
  } else {
    const rOf = (n) => Math.min(2.8, 0.6 + 0.26 * Math.sqrt(n)) * PT;   // size: the square root of the open in-scope roles, capped (about 80 roles)
    ctx.lineWidth = 0.35 * PT; ctx.strokeStyle = rgbS(T.ring); ctx.globalAlpha = lit ? 0.18 : 0.4; const pr = new Path2D(); for (const it of rings) { pr.moveTo(it.x + R * 0.95, it.y); pr.arc(it.x, it.y, R * 0.95, 0, 7); } ctx.stroke(pr);
    ctx.globalAlpha = lit ? 0.25 : 0.5; ctx.fillStyle = rgbS(T.grey); const pg = new Path2D(); for (const it of outs) { pg.moveTo(it.x + R * 0.85, it.y); pg.arc(it.x, it.y, R * 0.85, 0, 7); } ctx.fill(pg);
    const big = [...ins].sort((a, b) => b.n - a.n);
    for (const it of big) { const on = !lit || lit.has(it.e.slug), r = lit && on ? Math.max(1.6 * PT, rOf(it.n)) : rOf(it.n); if (lit && on) continue;   // the narrative's companies come after the arcs
      ctx.globalAlpha = on ? 0.95 : 0.2; ctx.fillStyle = rgbS(famRgb(it.e.c1));
      ctx.beginPath(); ctx.arc(it.x, it.y, r, 0, 7); ctx.fill(); ctx.globalAlpha = on ? 0.9 : 0.3; ctx.lineWidth = 0.35 * PT; ctx.strokeStyle = T.bg; ctx.stroke(); }
    counts.tracked = ins.length + outs.length + rings.length; counts.inScope = ins.length; counts.outOnly = outs.length; counts.watched = rings.length;
    counts.inScopeRoles = ins.reduce((t, it) => t + it.n, 0);
    o.rOf = rOf; o.ins = ins;
  }
  // the narrative's arcs: from the focus to each close company, curved, thicker for the closer ones; the focus ringed
  if (near && near.length) { const f0 = ins.find((it) => it.e === focus) || { x: sx(focus.x), y: sy(focus.y), n: inN.get(Ly.ents.indexOf(focus)) || 0 }, s0 = near[0][0];
    ctx.save(); ctx.lineCap = 'round'; for (const [j, [s, it]] of near.entries()) { const kc = (j % 2 ? -1 : 1) * (0.15 + 0.05 * (j % 3)), mx = (f0.x + it.x) / 2, my = (f0.y + it.y) / 2, dx = it.x - f0.x, dy = it.y - f0.y, c = [mx - dy * kc, my + dx * kc];
      ctx.globalAlpha = 0.75; ctx.strokeStyle = T.arc; ctx.lineWidth = (0.5 + 0.9 * (s / s0) ** 4) * PT; ctx.beginPath(); ctx.moveTo(f0.x, f0.y); ctx.quadraticCurveTo(c[0], c[1], it.x, it.y); ctx.stroke(); }
    for (const it of [f0, ...near.map((x) => x[1])]) { if (!it.e) continue; const r = Math.max(1.6 * PT, o.rOf(it.n || 1)); ctx.globalAlpha = 1; ctx.fillStyle = rgbS(famRgb(it.e.c1)); ctx.beginPath(); ctx.arc(it.x, it.y, r, 0, 7); ctx.fill(); ctx.lineWidth = 0.7 * PT; ctx.strokeStyle = T.bg; ctx.stroke(); }
    ctx.globalAlpha = 1; ctx.lineWidth = 0.8 * PT; ctx.strokeStyle = T.ink; ctx.beginPath(); ctx.arc(f0.x, f0.y, Math.max(1.6 * PT, o.rOf ? o.rOf(f0.n || 1) : R) + 1.4 * PT, 0, 7); ctx.stroke(); ctx.restore(); o.f0 = f0; }
  return { counts, near, ins, outs, rings, inN };
}
// a narrative label: its name and open in-scope roles, placed outward from the focus (along the ray from the focus through the company, then turned a little
// either way), a short leader back to the dot when it is not beside it; the focus itself: below or above its ring
function printNarrativeLabel(it, nm, isF, o, lab, res) {
  const { T, PT } = o, f0 = o.f0, r = Math.max(1.6 * PT, o.rOf(it.n || 1)), fs = (isF ? 6.5 : 5.6) * PT, lines = [nm, `${(it.n || 0).toLocaleString(isDe() ? 'de-DE' : 'en')} open roles`];
  const cands = []; if (isF) { const g = r + 2.6 * PT; cands.push([it.x, it.y + g + 1.1 * fs, 'center'], [it.x, it.y - g - 1.1 * fs, 'center'], [it.x - g, it.y, 'right'], [it.x + g, it.y, 'left']); }
  else { let a = Math.atan2(it.y - f0.y, it.x - f0.x); if (Math.hypot(it.x - f0.x, it.y - f0.y) < 4 * PT) a = Math.PI * (0.75 + 0.5 * (res.near.findIndex((x) => x[1] === it) % 2));   // on top of the focus: away from it, left
    const onTop = Math.hypot(it.x - f0.x, it.y - f0.y) < 12 * PT, das = onTop ? Array.from({ length: 16 }, (_, q) => q * Math.PI / 8) : [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1];
    for (const d of [r + 2.5 * PT, r + 7 * PT, r + 12 * PT, r + 18 * PT, r + 26 * PT, r + 34 * PT]) for (const da of das) { const c = Math.cos(a + da), sn = Math.sin(a + da), X = it.x + c * d, Y = it.y + sn * d;
      cands.push([X, Y, c > 0.3 ? 'left' : c < -0.3 ? 'right' : 'center', d > r + 3 * PT ? [it.x, it.y, r] : null]); } }
  return lab.put({ lines, fs, weight: isF ? 700 : 600, sub: 0.85, color: T.ink, halo: T.halo, haloW: 0.22 * fs, cands, pad: 1.6 * PT, tier: 2 });
}
// the labels of the roles and companies maps (after the vignette): tier 1 the families, tier 2 the major groups (roles) or the largest employers (companies)
function printLabels(ctx, P, o, res, lab) {
  const { Ly, roles } = P, { T, PT, xp } = o, famPts = new Map(), out = { families: 0, groups: 0, companies: 0 };
  const W0 = W, H0 = H;   // the map box in logical units (the patches are found inside it)
  for (const it of res.ins) { if (!famPts.has(it.e.c1)) famPts.set(it.e.c1, []); famPts.get(it.e.c1).push([it.x, it.y]); }
  const minN = Math.max(roles ? 40 : 6, 0.004 * res.ins.length), lit = !!res.near;
  // tier 1: every family with enough in-scope points, the largest first, at its main patch; size 9 to 11 pt by its share
  const fams = [...famPts].filter(([, p]) => p.length >= minN).sort((a, b) => b[1].length - a[1].length), nMax = fams.length ? fams[0][1].length : 1;
  const famLabels = () => { for (const [c1, pts] of fams) { const pk = mainPatch(pts, W0, H0); if (!pk) continue; if (!roles && pk[2] < 0.3 * pts.length) { out.familyDiffuse = (out.familyDiffuse || 0) + 1; continue; }   // a company map family spread thin: no name (it would name a spot that is not its)
    const r = Ly.regions[c1], nm = r.label ? r.label[0] : nameOf(r);
    const fs = (roles ? 5.5 + 1.0 * Math.sqrt(pts.length / nMax) : 5.5) * PT, lines = wrapText(nm, 22, 3), h = lines.length * fs * 1.12;
    const b = lab.put({ lines, fs, weight: 700, color: T.ink, halo: T.halo, haloW: 0.24 * fs, alpha: lit ? 0.55 : 1, cands: aroundPt(pk[0], pk[1], 0.9 * fs, h).concat(aroundPt(pk[0], pk[1], 2.2 * fs, h).slice(1), leaderCands(pk[0], pk[1], 0, [3.5 * fs, 5 * fs])), pad: 2.5 * PT, padX: fs, tier: 1 });
    if (b) out.families++; else out.familyMissed = (out.familyMissed || []).concat(nm); } };
  if (roles) famLabels();   // the role map: the families first; the company map: its companies first (the top employers are what it is read for), the families around them
  const famNames = new Set(fams.map(([c1]) => (Ly.regions[c1].label || [''])[0].toLowerCase()));
  if (roles) {
    // tier 2: the largest groups (neighbourhoods) by in-scope roles, named once, never a family's own name; 6.5 pt regular
    const hp = new Map(); for (const it of res.ins) { const h = it.e.c2; if (h < 0 || !Ly.hoods[h]) continue; if (!hp.has(h)) hp.set(h, []); hp.get(h).push([it.x, it.y]); }
    const seen = new Set(famNames), cap = xp.labels ?? 12, stems = (t) => String(t).toLowerCase().split(/[^a-zäöüß]+/).filter((w) => w.length >= 4).map((w) => w.slice(0, 6));
    const famOfHood = new Map(); for (const it of res.ins) if (!famOfHood.has(it.e.c2)) famOfHood.set(it.e.c2, it.e.c1);
    for (const [h, pts] of [...hp].sort((a, b) => b[1].length - a[1].length)) { if (out.groups >= cap) break; const r = Ly.hoods[h], nm = r.label ? r.label[0] : nameOf(r), key = nm.toLowerCase();
      const fr = Ly.regions[famOfHood.get(h)], fst = new Set(stems(fr && fr.label ? fr.label[0] : '')); if (stems(nm).some((w) => fst.has(w))) { out.groupRedundant = (out.groupRedundant || 0) + 1; continue; }   // it repeats its family's name
      if (seen.has(key) || pts.length < minN) continue; const pk = mainPatch(pts, W0, H0); if (!pk) continue; const fs = 5.0 * PT, lines = wrapText(nm, 24, 3), hh = lines.length * fs * 1.12;
      if (lab.put({ lines, fs, weight: 500, color: T.sub, halo: T.halo, haloW: 0.24 * fs, alpha: 0.95, cands: aroundPt(pk[0], pk[1], 0.9 * fs, hh), pad: 2 * PT, tier: 2 })) { seen.add(key); out.groups++; } }
  } else {
    // tier 2: the companies with most in-scope open roles (narrative: the focus and its close companies), beside their dot; 6.5 pt
    const list = lit ? [o.f0 && o.f0.e ? o.f0 : null, ...res.near.map(([, it]) => it)].filter(Boolean) : [...res.ins].sort((a, b) => b.n - a.n), cap = lit ? list.length : xp.labels ?? 16, seen = new Set(), parents = [];
    if (lit) for (const it of list) { const r = Math.max(1.6 * PT, o.rOf(it.n || 1)) + 0.6 * PT; lab.reserve([it.x - r, it.y - r, it.x + r, it.y + r]); }   // no name over a dot of the constellation
    for (const it of list) { if (out.companies >= cap) break; const nm = printCoName(it.e.name); if (!nm || seen.has(nm.toLowerCase())) continue; const isF = lit && it.e.slug === xp.focus;
      const pk0 = nm.split(/\s+/)[0].toLowerCase(); if (!lit && pk0.length >= 3 && parents.some((q) => q.k === pk0 && Math.hypot(q.x - it.x, q.y - it.y) < 0.25 * W)) { out.parentMerged = (out.parentMerged || []).concat(nm); continue; }   // "Airbus Defence and Space" near "Airbus": the parent's label stands for both
      if (lit) { if (printNarrativeLabel(it, nm, isF, o, lab, res)) { seen.add(nm.toLowerCase()); out.companies++; } else out.companyMissed = (out.companyMissed || []).concat(nm); continue; }
      const fs = (isF ? 6.5 : 5.2) * PT, r = o.rOf(it.n || 1) + (isF ? 2.4 : 1.2) * PT, lines = [nm];
      if (lab.put({ lines, fs, weight: isF ? 700 : 500, color: T.ink, halo: T.halo, haloW: 0.24 * fs, cands: [[it.x + r, it.y, 'left'], [it.x - r, it.y, 'right'], [it.x, it.y - r - fs * 0.6, 'center'], [it.x, it.y + r + fs * 0.6, 'center'], [it.x + r, it.y - r, 'left'], [it.x - r, it.y - r, 'right'], [it.x + r, it.y + r, 'left'], [it.x - r, it.y + r, 'right'], ...leaderCands(it.x, it.y, o.rOf(it.n || 1) + 0.3 * PT, [r + 5 * PT, r + 9 * PT, r + 14 * PT, r + 20 * PT])], pad: 2.2 * PT, tier: 2 })) { seen.add(nm.toLowerCase()); parents.push({ k: pk0, x: it.x, y: it.y }); out.companies++; }
      else out.companyMissed = (out.companyMissed || []).concat(nm); }
  }
  return out;
}
// the geography in print: the shapes in a ramp for the background (light: dark is many), no page chrome, names at the shaded level: the regions (states) and
// cities with most open roles, sized by their count; a country's name only where the country is shaded as a whole and large enough on the image
const PRINT_GEO_RAMP = { light: ['#e3ecf8', '#c4d7f0', '#9dbce6', '#739dd8', '#4f80c6', '#3466ad', '#204d91'], neon: ['#1d3a6e', '#2a5298', '#3a6fbd', '#5b8fd6', '#86aee6', '#b3cff3', '#e3efff'] };
const GEO_CLASS = ['#1d3a6e', '#2a5298', '#3a6fbd', '#5b8fd6', '#86aee6', '#b3cff3', '#e3efff'].map(hexRgb);
function printGeoRgb(rgb) { if (!XP || !rgb) return rgb; const k = GEO_CLASS.findIndex((c) => c[0] === rgb[0] && c[1] === rgb[1] && c[2] === rgb[2]); return k < 0 ? rgb : hexRgb(PRINT_GEO_RAMP[XP.T.dark ? 'neon' : 'light'][k]); }
// the drawn geography layers (the active level and the coarser ones under it), their shapes on screen for the current view
function printGeoLayers(Lg) { geoSync(Lg); geoPaths(Lg); const out = [Lg]; for (const sid of geoLevels()) { if (sid === Lg.sid || !geo.data.has(sid)) continue; const L = geoLayer(sid); geoSync(L); geoPaths(L); out.push(L); } return out; }
// the countries on the map: every country unit of the drawn layers (Germany from its states), its visible area and label point, and its number (all its open roles)
function printCountries(Lg) {
  const ctry = new Map(), inView = (x, y) => x > 0 && y > 0 && x < W && y < H;
  for (const L of printGeoLayers(Lg)) for (const s of L.shapes) { if (!s.pr.length) continue; const lv = paLevelOf(s), cc = lv === 'country' ? String(s.id) : String(s.id).slice(0, 2);
    let a = ctry.get(cc); if (!a) ctry.set(cc, (a = { cc, s: null, x: 0, y: 0, w: 0, ar: 0, fine: false, shapes: [] }));
    if (L === Lg && lv !== 'country') a.fine = true; if (lv === 'country' && !a.s) a.s = s; if (a.L && a.L !== L) continue; a.L = L;   // one layer places a country's label (the finest that has it; Germany: its states)
    a.shapes.push(s); if (!inView(s.lx, s.ly)) continue; const w = Math.sqrt(s.ar || 1); a.x += s.lx * w; a.y += s.ly * w; a.w += w; a.ar += s.ar || 0; }
  return [...ctry.values()].map((a) => ({ ...a, x: a.w ? a.x / a.w : -1, y: a.w ? a.y / a.w : -1, v: printCountryVal(a.cc) }));
}
// the hubs: the roles with an exact site (the place file), grouped greedily within 40 km of the densest point; each hub is named after the city in it with
// most roles in the scope file (a suburb or a village with one big site folds into its metro), with its leading employers as a second line
function printHubs(Lg) {
  const D0 = PA.D, P0 = [], kmPx = (W / geoDeg()) / (111.32 * Math.cos(50 * Math.PI / 180)), R = 40 * kmPx;
  if (D0) for (let i = 0; i < D0.N; i++) { if (D0.cat[i] !== 1 || !D0.sel[i]) continue; const r = Math.max(-80, Math.min(80, D0.lat[i])) * Math.PI / 180;
    const [X, Y] = paXY((D0.lon[i] + 180) / 360, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2); P0.push({ i, X, Y, hub: -1 }); }
  const ccNames = new Set(); try { const dn = new Intl.DisplayNames(['en'], { type: 'region' }); for (const L of printGeoLayers(Lg)) for (const s0 of L.shapes) if (s0.kind === 'country') ccNames.add(String(dn.of(String(s0.id)) || '').toLowerCase()); } catch (e) { /* names only */ }
  const cities = []; for (const L of printGeoLayers(Lg)) L.ents.forEach((e, k) => { if (e.place && /^pl:[A-Z]{2}\|/.test(e.id) && !/[()\d]/.test(e.name) && !ccNames.has(String(e.name).toLowerCase()) && e.n > 0) cities.push({ name: e.name, n: e.n, cos: (L.coAt.get(k) || []).length, x: sx(e.x), y: sy(e.y) }); });   // a city of the scope file: never a site pin, a coded area or a country
  const hubs = [], near = (p, q, r) => (p.X - q.X) ** 2 + (p.Y - q.Y) ** 2 <= r * r;
  for (let round = 0; round < 40; round++) { let best = null, bn = 0;
    for (const p of P0) { if (p.hub >= 0 || p.X < 0 || p.Y < 0 || p.X > W || p.Y > H) continue; let n = 0; for (const q of P0) if (q.hub < 0 && near(p, q, R)) n++; if (n > bn) { bn = n; best = p; } }
    if (!best || bn < 5) break; const mem = P0.filter((q) => q.hub < 0 && near(best, q, R)); mem.forEach((q) => { q.hub = hubs.length; });
    const X = mem.reduce((t, q) => t + q.X, 0) / mem.length, Y = mem.reduce((t, q) => t + q.Y, 0) / mem.length;
    const nm = cities.filter((c) => (c.x - X) ** 2 + (c.y - Y) ** 2 <= R * R).sort((a, b) => b.n - a.n || b.cos - a.cos)[0];
    const byCo = new Map(); for (const q of mem) { const c = D0.coName ? D0.coName[D0.co[q.i]] : ''; byCo.set(c, (byCo.get(c) || 0) + 1); }
    const top = [...byCo].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([slug, k]) => [coBy.has(slug) ? printCoName(coBy.get(slug).name) : slug, k]);
    hubs.push({ X, Y, n: mem.length, name: nm ? nm.name : '', top, cand: cities.filter((c) => (c.x - X) ** 2 + (c.y - Y) ** 2 <= R * R).sort((a, b) => b.n - a.n).slice(0, 4).map((c) => [c.name, c.n]) }); }
  return { hubs, R, sited: P0.length };
}
function printGeoLabels(ctx, P, o, lab, G) {
  const { T, PT } = o, out = { countries: 0, hubs: 0 }; if (!PA.ready) return out;
  const fmt = (n) => n.toLocaleString(isDe() ? 'de-DE' : 'en'), name = (a) => { if (a.s) return geoNameOf(a.s); try { return new Intl.DisplayNames([isDe() ? 'de' : 'en'], { type: 'region' }).of(a.cc) || a.cc; } catch (e) { return a.cc; } };
  // the hub bubbles first (reserved, drawn now, under the names): area by its sited roles
  const hubs = G.hubs.slice(0, o.xp.hubs ?? 9), hTop = hubs.length ? hubs[0].n : 1, rOf = (n) => (1.4 + 5.6 * Math.sqrt(n / hTop)) * PT;
  ctx.save(); for (const h of hubs) { h.r = rOf(h.n); ctx.globalAlpha = 0.78; ctx.fillStyle = T.hub; ctx.beginPath(); ctx.arc(h.X, h.Y, h.r, 0, 7); ctx.fill(); ctx.globalAlpha = 1; ctx.lineWidth = 0.6 * PT; ctx.strokeStyle = T.bg; ctx.stroke(); } ctx.restore();
  // the hubs' names first, beside their bubble or out on a short leader: the city and its sited roles
  for (const h of hubs) { if (!h.name) continue; const fs = (6.6 + 1.4 * Math.sqrt(h.n / hTop)) * PT, g = h.r + 1.2 * PT;   // the place and its roles only (an employer beside a place distracts on the map)
    if (lab.put({ lines: [`${h.name} ${fmt(h.n)}`], fs, weight: 700, auto: true, color: T.ink, halo: T.halo, haloW: 0.18 * fs, cands: [[h.X + g, h.Y, 'left'], [h.X - g, h.Y, 'right'], [h.X, h.Y - g - 1.1 * fs, 'center'], [h.X, h.Y + g + 1.1 * fs, 'center'], ...leaderCands(h.X, h.Y, h.r, [g + 6 * PT, g + 12 * PT, g + 18 * PT, g + 26 * PT, g + 34 * PT])], pad: 1 * PT, tier: 2 })) out.hubs++;
    else out.hubMissed = (out.hubMissed || []).concat(h.name); }
  // the countries: the largest by open roles (at least 0.4 % of the largest), each with enough room on the image for its name; the name and the number in one label
  const cs = G.countries.filter((a) => a.v > 0 && a.w > 0).sort((a, b) => b.v - a.v), vTop = cs.length ? cs[0].v : 1;
  for (const a of cs) { if (out.countries >= (o.xp.countries ?? 10) || a.v < 0.004 * vTop) break; const nm = name(a), fs = (6.4 + 2.3 * Math.sqrt(a.v / vTop)) * PT;
    ctx.font = `700 ${fs}px ${PRINT_FONT}`; const w = ctx.measureText(nm).width; if (a.ar < 1.3 * w * 2.2 * fs) continue;   // too small on the image for its name
    const tm = ctx.getTransform(), inside = (x, y) => a.shapes.some((s0) => s0.path && ctx.isPointInPath(s0.path, tm.a * x + tm.e, tm.d * y + tm.f, 'evenodd'));
    const cands = []; for (let ring = 0; ring <= 5; ring++) for (let q = 0; q < (ring ? 8 * ring : 1); q++) { const an = ring ? q * 2 * Math.PI / (8 * ring) : 0, x = a.x + Math.cos(an) * ring * 1.6 * fs, y = a.y + Math.sin(an) * ring * 1.1 * fs; if (inside(x, y)) cands.push([x, y, 'center']); }   // a lattice inside the country, nearest first
    if (lab.put({ lines: [nm, fmt(a.v)], fs, weight: 700, sub: 0.8, auto: true, color: T.ink, halo: T.halo, haloW: 0.18 * fs, cands, pad: 1.2 * PT, tier: 1 })) out.countries++; else out.countryMissed = (out.countryMissed || []).concat(nm); }
  out.hubList = hubs.map((h) => [h.name, h.n, h.top, h.cand]); out.countryList = cs.slice(0, 14).map((a) => [name(a), a.v, a.w > 0]);
  return out;
}
// the key: one line of counts from what was drawn, and the marks it uses, in the image's bottom-left margin (device units: k px per pt)
function printKey(ctx, T, lines, marks, m, k, cw, ch) {
  const fs = 6 * k, items = []; ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.font = `600 ${fs}px ${PRINT_FONT}`; let w = ctx.measureText(lines[0]).width + 6 * k; ctx.font = `400 ${fs}px ${PRINT_FONT}`;
  for (const mk of marks) { const r = (mk.r || 1.3) * k, sw = mk.cols ? (mk.cols.length - 1) * 1.7 * r + 2 * r : 2 * r; items.push({ mk, r, sw }); w += sw + 2 * k + ctx.measureText(mk.t).width + 6 * k; }
  const h = 2.2 * fs, pad = 3 * k, bw = w + 2 * pad, bh = h, cands = [[m, ch - m - bh], [cw - m - bw, ch - m - bh], [m, m], [cw - m - bw, m]], bg = hexRgb(T.bg);
  const ink = (x, y) => { const d = ctx.getImageData(Math.max(0, Math.round(x)), Math.max(0, Math.round(y)), Math.min(Math.round(bw), cw), Math.round(bh)).data; let n = 0; for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 24) n++; return n; };
  let best = cands[0], bn = Infinity; for (const c of cands) { const n = ink(c[0], c[1]); if (n < bn) { bn = n; best = c; } }
  const [x0, y0] = best; ctx.globalAlpha = 0.85; ctx.fillStyle = T.bg; ctx.beginPath(); ctx.roundRect(x0, y0, bw, bh, 3 * k); ctx.fill(); ctx.globalAlpha = 1;
  let x = x0 + pad, y = y0 + bh / 2; ctx.font = `600 ${fs}px ${PRINT_FONT}`; ctx.fillStyle = T.ink; ctx.fillText(lines[0], x, y); x += ctx.measureText(lines[0]).width + 6 * k; ctx.font = `400 ${fs}px ${PRINT_FONT}`;
  for (const { mk, r, sw } of items) {
    if (mk.cols) mk.cols.forEach((c, i) => { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x + r + i * 1.7 * r, y, r, 0, 7); ctx.fill(); });
    else { ctx.beginPath(); ctx.arc(x + r, y, r, 0, 7); if (mk.ring) { ctx.lineWidth = 0.5 * k; ctx.strokeStyle = mk.col; ctx.stroke(); } else { ctx.fillStyle = mk.col; ctx.fill(); } }
    x += sw + 2 * k; ctx.fillStyle = T.sub; ctx.fillText(mk.t, x, y); x += ctx.measureText(mk.t).width + 6 * k; }
  ctx.restore(); return [x0, y0, bw, bh];
}
async function renderPrint({ scale = 4, theme = 'light', frame = [900, 640], inScope, focus, focusN, geoCam, wash, contours, labels, hubs, countries, crop, ptWidth = 482, key = true } = {}) {
  const keep = [W, H, BW, BH], z0 = { ...st.z }, T = PRINT_THEMES[theme] || PRINT_THEMES.light; setMap(frame[0], frame[1]);
  const ids = inScope === 'all' ? 'all' : inScope ? (inScope instanceof Set ? inScope : new Set(inScope)) : null;
  XP = { T, theme }; const xp = { focus, focusN, wash, contours, labels, hubs, countries, crop };
  try {
    const geoM = st.mode === 'geo';
    if (geoM && geoCam) { const F = geoFrame(), r = geoCam.lat * Math.PI / 180, wx = (geoCam.lon + 180) / 360, wy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
      st.z = { s: 360 * W / (F.p * geoCam.deg), cx: 0.5 + (wx - F.mx) * F.p / BW, cy: 0.5 + (wy - F.my) * F.p / BH }; }
    if (!geoM && focus && coBy.has(focus) && st.mode === 'companies') {   // the narrative: the closest companies with in-scope roles (cosine of the company vectors, as the page's similar-companies link); zoomed to them
      const fe = coBy.get(focus), inS = (id) => ids === 'all' || !ids || ids.has(id), sc = [];
      if (fe.vec) for (const e of layers.companies.ents) { if (e === fe || !e.vec || !e.idx.some((i) => inS(rows[i][0]))) continue; let s = 0; for (let d = 0; d < D; d++) s += fe.vec[d] * e.vec[d]; sc.push([s, e]); }
      sc.sort((a, b) => b[0] - a[0]); xp.near = sc.slice(0, focusN || 9); const pts = [fe, ...xp.near.map((x) => x[1])], xs = pts.map((e) => e.x), ys = pts.map((e) => e.y);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), s = Math.max(1, Math.min(16, 0.86 * W / (BW * Math.max(x1 - x0, 0.01)), 0.8 * H / (BH * Math.max(y1 - y0, 0.01))));
      st.z = { s, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; }
    else if (!geoM && st.mode === 'companies' && crop !== false) {   // the active core: the 2nd to 98th percentile of the hiring companies (in scope) on both axes
      const inS = (id) => ids === 'all' || !ids || ids.has(id), hx = [], hy = []; for (const e of layers.companies.ents) if (e.idx.some((i) => inS(rows[i][0]))) { hx.push(e.x); hy.push(e.y); }
      if (hx.length > 20) { hx.sort((a, b) => a - b); hy.sort((a, b) => a - b); const q = (A, p) => A[Math.floor(p * (A.length - 1))], x0 = q(hx, 0.02), x1 = q(hx, 0.98), y0 = q(hy, 0.02), y1 = q(hy, 0.98);
        st.z = { s: Math.max(1, Math.min(4, W / (BW * (x1 - x0)), H / (BH * (y1 - y0)))), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; } }
    if (st.mode === 'roles') { const Lr = layers.roles, xs = Lr.ents.map((e) => e.x).sort((a, b) => a - b), ys = Lr.ents.map((e) => e.y).sort((a, b) => a - b), q = (A, p) => A[Math.floor(p * (A.length - 1))];   // the role map: the whole anchored layout cropped to its content (the page's own fit differs by data set)
      const x0 = q(xs, 0.002), x1 = q(xs, 0.998), y0 = q(ys, 0.002), y1 = q(ys, 0.998); st.z = { s: Math.max(1, Math.min(W / (BW * (x1 - x0)), H / (BH * (y1 - y0)))), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; }
    const P = prepare(THEMES[T.dark ? 'neon' : 'light']); P.paper = T.bg; P.ink = T.ink; P.T = { ...P.T, bg: T.bg, halo: T.bg };   // the print background everywhere (the screen theme's own bg would show as a box)
    const cw = Math.round(900 * scale), ch = Math.round(900 * scale * H / W), m = 0.025 * cw;   // a tight margin: the map fills the page
    const c = document.createElement('canvas'); c.width = cw; c.height = ch;
    const ctx = c.getContext('2d'); ctx.fillStyle = T.bg; ctx.fillRect(0, 0, cw, ch);
    const kpt = cw / ptWidth;   // device px per printed point
    const keyH = 0, u = Math.min((cw - 2 * m) / W, (ch - 2 * m - keyH) / H), ox = (cw - u * W) / 2, oy = (ch - keyH - u * H) / 2;   // keyH: the key's band at the bottom (three lines)
    ctx.setTransform(u, 0, 0, u, ox, oy);
    const PT = kpt / u, ext = [-ox / u, -oy / u, (cw - ox) / u, (ch - oy) / u], lab = printLabeller(ctx, ext, PT), o = { T, ext, PT, inScope: ids, xp };
    const info = { preset: 'print', scale, theme, mode: st.mode, width: cw, height: ch, mapScale: u, pxPerPt: kpt };
    let keyLines = [], marks = [], legend = null;
    const nf = (n) => n.toLocaleString(isDe() ? 'de-DE' : 'en');
    // the vignette: an ellipse of the image's aspect, clear in the middle, fading to the background at the corners
    // the fade: the outer band (about twice the margin) fades from the background into the map on every side, so the edge is soft but the map keeps the page
    const vignette = () => { if (!(T.vignette > 0)) return; const bg = hexRgb(T.bg), f = 2.2 * m; ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
      for (const [x0, y0, x1, y1, rx, ry, rw, rh] of [[0, 0, f, 0, 0, 0, f, ch], [cw, 0, cw - f, 0, cw - f, 0, f, ch], [0, 0, 0, f, 0, 0, cw, f], [0, ch, 0, ch - f, 0, ch - f, cw, f]]) {
        const g1 = ctx.createLinearGradient(x0, y0, x1, y1); g1.addColorStop(0, `rgba(${bg},1)`); g1.addColorStop(0.45, `rgba(${bg},0.6)`); g1.addColorStop(1, `rgba(${bg},0)`); ctx.fillStyle = g1; ctx.fillRect(rx, ry, rw, rh); }
      ctx.restore(); };
    if (!geoM) {
      const res = paintPrint(ctx, P, o); vignette(); ctx.setTransform(u, 0, 0, u, ox, oy);
      const lb = printLabels(ctx, P, o, res, lab); Object.assign(info, res.counts, lb);
      const fam = [...new Set(res.ins.map((it) => it.e.c1))].sort((a, b) => a - b).map((c1) => { const q = printRgb(P.Ly, c1, T), r = P.Ly.regions[c1]; return [`rgb(${q})`, r.label ? r.label[0] : nameOf(r)]; });
      legend = null;   // one short line: the PDF caption carries the explanations
      if (P.roles) { keyLines = [ids && ids !== 'all' ? `${nf(res.counts.tracked)} roles tracked · ${nf(res.counts.inScope)} in scope` : ids === 'all' ? `${nf(res.counts.inScope)} roles in scope` : `${nf(res.counts.tracked)} roles`];
        marks = [{ cols: fam.slice(0, 5).map((f) => f[0]), t: ids && ids !== 'all' ? 'in scope (colour: job family)' : 'colour: job family', r: 1.1 }]; if (ids && ids !== 'all') marks.push({ col: `rgb(${T.grey})`, t: 'tracked, not in scope', r: 1.1 }); }
      else { keyLines = [ids && ids !== 'all' ? `${nf(res.counts.tracked)} companies tracked · ${nf(res.counts.inScope)} hiring in scope · ${nf(res.counts.watched)} watched` : ids === 'all' ? `${nf(res.counts.tracked)} companies · ${nf(res.counts.inScope)} hiring in scope · ${nf(res.counts.watched)} watched` : `${nf(res.counts.tracked)} companies · ${nf(res.counts.inScope)} hiring · ${nf(res.counts.watched)} watched`];
        marks = [{ cols: fam.slice(0, 5).map((f) => f[0]), t: 'hiring (colour: job family, size: open roles)', r: 1.1 }]; if (ids && ids !== 'all') marks.push({ col: `rgb(${T.grey})`, t: 'hiring outside scope only', r: 1.1 }); marks.push({ ring: true, col: `rgb(${T.ring})`, t: 'watched (no open role right now)', r: 1.1 });
        if (res.near) { keyLines = [`${printCoName(focus && coBy.get(focus).name)} and its ${res.near.length} closest companies by what they hire for · open roles in scope`]; marks = []; } }
    } else {
      // the shade: a country by all its open roles (one geometric scale, 7 classes); a country drawn by its states keeps its own class as its centre and
      // its states vary around it by their roles with an exact site, relative to each other (up to 3 classes down, none up)
      const ramp = PRINT_GEO_RAMP[T.dark ? 'neon' : 'light'].map(hexRgb), Lg0 = P.Ly, G = { countries: printCountries(Lg0) };
      const vmax = Math.max(1, ...G.countries.map((a) => a.v)), br = Array.from({ length: 7 }, (_, i) => Math.pow(vmax, i / 7)), cls = (v) => { let k = 0; for (let i = 0; i < 7; i++) if (v >= br[i]) k = i; return k; };
      const stMax = new Map(); for (const s0 of Lg0.shapes) { if (paLevelOf(s0) === 'country') continue; const u0 = paUnit(s0), cc = String(s0.id).slice(0, 2); if (u0) stMax.set(cc, Math.max(stMax.get(cc) || 0, u0.n)); }
      XP = { ...XP, xp, rivers: !!(geoCam && geoCam.rivers), shade: (s0) => { const lv = paLevelOf(s0), u0 = paUnit(s0); if (!u0) return null;
        if (lv === 'country') { const v = printCountryVal(String(u0.id)); return v > 0 ? ramp[cls(v)] : null; }
        const cc = String(s0.id).slice(0, 2), kc = cls(printCountryVal(cc)), m0 = stMax.get(cc) || 1, rel = u0.n > 0 ? Math.log1p(u0.n) / Math.log1p(m0) : 0; return ramp[Math.max(0, Math.min(6, kc - 3 + Math.round(3 * rel)))]; } };
      paintGeo(ctx, P, { screen: false, names: 'many', ff: 3, ts: PT, noLabels: true }); ctx.setTransform(u, 0, 0, u, ox, oy);
      // the country borders over the shades: each country reads as one unit
      ctx.save(); ctx.strokeStyle = T.border; ctx.lineWidth = 0.75 * PT; ctx.lineJoin = 'round'; const doneB = new Set();
      for (const L of printGeoLayers(Lg0)) for (const s0 of L.shapes) { if (s0.kind !== 'country' || !s0.path || doneB.has(s0.id)) continue; doneB.add(s0.id); ctx.stroke(s0.path); } ctx.restore();
      Object.assign(G, printHubs(Lg0));
      const lb = printGeoLabels(ctx, P, o, lab, G); Object.assign(info, lb, { deg: Math.round(geoDeg() * 10) / 10, breaks: br.map((x) => Math.round(x)) });
      const D0 = PA.D, cnt = D0 ? D0.cnt : null, onMap = G.countries.filter((a) => a.w > 0).reduce((t, a) => t + a.v, 0), withC = cnt ? cnt.located + cnt.country : 0, inHubs = G.hubs.slice(0, xp.hubs ?? 9).reduce((t, h) => t + h.n, 0);
      Object.assign(info, { onMap, elsewhere: withC - onMap, none: cnt ? cnt.none : 0, sited: G.sited, inHubs });
      info.footnote = cnt ? `${nf(D0.nSel)} open roles in scope: ${nf(onMap)} in the countries on this map, ${nf(withC - onMap)} in other countries, ${nf(cnt.none)} without a known country. Country shade and number: all its open roles. German states: shaded by roles with an exact site, relative to each other. Bubbles: roles with an exact site within 40 km (${nf(inHubs)} of the ${nf(cnt.located)} roles with an exact site); many employers list roles by country only, so hubs such as Toulouse, Hamburg or London are under-counted.` : '';
      keyLines = [`${nf(D0 ? D0.nSel : 0)} open roles in scope`];
      marks = [{ cols: ramp.map((c) => `rgb(${c})`), t: `1 → ${nf(Math.round(vmax))} per country`, r: 1.1 }, { col: T.hub, t: 'hub: roles at an exact site', r: 1.3 }];
    }
    if (key) info.keyBox = printKey(ctx, T, keyLines, marks, m, kpt, cw, ch).map(Math.round);
    info.key = keyLines; info.labels = lab.placed;
    // self-checks: no two labels overlap, no name twice, the smallest type
    const L0 = lab.placed; let overlaps = 0; for (let i = 0; i < L0.length; i++) for (let j = i + 1; j < L0.length; j++) { const a = L0[i].box, b = L0[j].box; if (a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]) overlaps++; }
    const names = L0.filter((l) => l.tier !== 3).map((l) => l.t.toLowerCase()); info.checks = { overlaps, duplicates: names.length - new Set(names).size, minPt: Math.min(...L0.map((l) => l.pt)), n: L0.length };
    lastRender = info;
    return await new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('the image could not be made'))), 'image/png'));
  } finally { [W, H, BW, BH] = keep; st.z = z0; XP = null; }
}
// the current view as a PNG Blob, on the theme's background with a margin of 4 % of the width on every side; the logical W x H
// frame (the stage's size, or frame: [w, h] for a fixed one) is fitted into the rest at one uniform scale. The image is 900 * scale
// wide. Fonts are drawn at scale * textScale px (default 0.6 for the 'many' names).
let lastRender = null;
async function renderImage(opts = {}) {
  if (opts.preset === 'print') return renderPrint(opts);   // the print preset: its own painter (see renderPrint)
  const { scale = 4, names = 'many', theme = 'neon', textScale, frame } = opts;
  const keep = [W, H, BW, BH]; if (frame) setMap(frame[0], frame[1]);
  try {
    const T = THEMES[theme] || THEMES.neon, P = prepare(T); P.paper = css('--panel', '#fff');
    const cw = Math.round(900 * scale), ch = Math.round(900 * scale * H / W), m = 0.04 * cw;
    const c = document.createElement('canvas'); c.width = cw; c.height = ch;
    const ctx = c.getContext('2d'); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.fillStyle = T.bg || P.paper; ctx.fillRect(0, 0, cw, ch);
    const u = Math.min((cw - 2 * m) / W, (ch - 2 * m) / H), ox = (cw - u * W) / 2, oy = (ch - u * H) / 2;
    ctx.setTransform(u, 0, 0, u, ox, oy);
    const ts = (textScale ?? (names === 'many' ? 0.6 : 1)) * scale / u;
    const res = paintAny(ctx, P, { screen: false, names, ff: Math.min(4, scale / 1.5), ts });
    lastRender = { scale, names, theme, mode: st.mode, width: cw, height: ch, mapScale: u, shown: res.shown, ...res.counts };
    return await new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('the image could not be made'))), 'image/png'));
  } finally { [W, H, BW, BH] = keep; }
}
async function saveImage() {
  const btn = $('atlas-save-img'), title = btn.title; btn.disabled = true; btn.title = pick('Rendering…', 'Wird erstellt …');
  try { const blob = await renderImage({ scale: 5 }), a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = st.mode === 'roles' ? 'atlas-roles.png' : st.mode === 'geo' ? 'atlas-geography.png' : 'atlas-companies.png';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } finally { btn.disabled = false; btn.title = title; }
}
// the stage's own full screen (the browser's, Esc leaves it); a refused request is ignored
function toggleFs() { try { const on = fsEl() === stage; const p = on ? (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen?.()) : (stage.requestFullscreen ? stage.requestFullscreen() : stage.webkitRequestFullscreen?.()); if (p && p.catch) p.catch(() => {}); } catch (e) { /* not allowed here */ } }
// the stage resized, or the window, or full screen changed: the map follows (see fitView)
new ResizeObserver(relayout).observe(stage); window.addEventListener('resize', relayout);
document.addEventListener('fullscreenchange', relayout); document.addEventListener('webkitfullscreenchange', relayout);
// switch the view (for the export script and the page): mode 'roles' or 'companies', scope the index of config.json's scopes
function setView({ mode = st.mode, scope = st.scope } = {}) {
  if (mode === 'geo' && !GEO) return geoLoad().then(() => (GEO ? setView({ mode, scope }) : null));
  stopAnim(); lnk = null; st.mode = mode; st.scope = scope; st.open.clear(); st.sample = [];
  mount.querySelectorAll('#atlas-mode button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.m === mode)));
  $('atlas-scope').value = String(scope); layers.roles = roleMapFor(scope); fitOrWhole(); updateModeHeader(); resample();
}
// the page's colour scheme changed: redraw in the other theme
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => draw());
// a site's own switch: redraw when the root's data-theme or the body's data-mode changes
const themeWatch = new MutationObserver(() => draw());
themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
if (document.body) themeWatch.observe(document.body, { attributes: true, attributeFilter: ['data-mode'] });
// how well each point fits the visitor's profile, 0..1: its rank among the visible points by taste score (the best fifth near 1).
// With few signals the contrast is reduced, so a thin profile only tints the map.
function fitOf(Ly) {
  const n = Ly.n, sc = new Float32Array(n).fill(-9), order = [];
  Ly.ents.forEach((e, k) => { if (!vis[k] || !e.idx.length) return; let best = -9; for (const i of e.idx) best = Math.max(best, taste.pos[i] - taste.pen[i]); sc[k] = best; order.push(k); });
  order.sort((a, b) => sc[a] - sc[b]); const out = new Float32Array(n).fill(0.25), contrast = Math.min(1, 0.4 + taste.signals / 15);
  order.forEach((k, r) => { const p = Math.pow((r + 1) / order.length, 2.2); out[k] = (1 - contrast) * 0.6 + contrast * p; });
  return out;
}
// a soft colour field behind the points: each region's colour, blended where regions meet, stronger where points are dense.
// o.strength; o.L and o.C: the colours' lightness and chroma target; o.ff: the grid factor (the grid is ff times finer and the blur
// passes ff*ff more, so the softness stays the same in map units); o.extra: more blur passes (a wider glow); o.additive: 'lighter'; o.op: the blend mode; o.alpha: the layer's alpha (a change of view cross-fades it)
let iact = 0, iactT = 0, iactRes = false;   // a zoom or pan in progress: its frames are the last full frame, scaled (no labels, no re-layout); the full draw follows 150 ms after the last step
let wheelPrev = 0;   // the time of the wheel step before: a wheel that keeps turning (steps under 0.7 s apart) on the geography waits 450 ms for its sharp frame, so a slow wheel is not one full draw (0.2 to 0.6 s) per step
const iactStart = (res, ms = 150) => { stage.classList.add('iact'); iact = performance.now(); iactRes = iactRes || res; clearTimeout(iactT); iactT = setTimeout(() => { iact = 0; stage.classList.remove('iact'); const r = iactRes; iactRes = false; if (r) resample(); else draw(); }, ms); };
const iactStop = () => { stage.classList.remove('iact'); iact = 0; iactRes = false; clearTimeout(iactT); };
let lastField = null, coN = null, anim = null, animRaf = 0, labA = 1, base = null;   // base: the last full frame without labels (see paintMap's keep)   // coN: the open roles of each company in the filter (prepare)
function colourField(ctx, Ly, o) {
  const f = o.ff || 1, GW = Math.round(96 * f * W / BW), GH = Math.round(68 * f * H / BH);
  // regions are mixed as hue directions (unit vectors around the OKLCH wheel), not as RGB: an RGB average of two hues is greyer
  // than either. Each cell then takes the vivid colour of its mixed hue, so borders between regions stay saturated.
  const A = new Float32Array(GW * GH), B = new Float32Array(GW * GH), N = new Float32Array(GW * GH), C0 = new Float32Array(GW * GH), W0 = new Float32Array(GW * GH), WA = o.wt ? new Float32Array(GW * GH) : null;   // W0: the weighted count; WA: the same for all points (linked pass)
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x) / W, Y0 = sy(e.y) / H; if (X0 < 0 || X0 >= 1 || Y0 < 0 || Y0 >= 1) return;
    const q = Math.floor(Y0 * GH) * GW + Math.floor(X0 * GW), wb = Ly.kind === 'companies' ? 0.6 + 0.35 * Math.sqrt(coN[k]) : 1; if (WA) WA[q] += wb;
    const u = o.wt ? o.wt(k) : 1; if (!(u > 0)) return;   // o.wt (the linked pass): an entity's share, its link weight; 0 adds nothing
    const h = hueOf(e) * Math.PI / 180, w = fit && !o.wt ? 0.08 + fit[k] * fit[k] : 1, wt = wb * u;   // a company weighs 0.6 + sqrt(its open roles) (a residual glow without roles), a role 1
    A[q] += Math.cos(h) * w * u; B[q] += Math.sin(h) * w * u; N[q] += w * u; C0[q] += u; W0[q] += wt; });
  const raw = Float32Array.from(C0), nz = [...raw].filter((x) => x > 0).sort((a, b) => a - b), typical = nz.length ? nz[Math.floor(nz.length / 2)] : 1;
  if (!o.wt) densAt = (px, py) => { const q = Math.min(GH - 1, Math.max(0, Math.floor(py / H * GH))) * GW + Math.min(GW - 1, Math.max(0, Math.floor(px / W * GW))); return Math.max(1, raw[q] / typical); };
  const passes = Math.max(1, Math.round((4 + Math.min(4, Math.round(Math.log2(st.z.s + 1))) + (o.extra || 0)) * f * f)); for (const X of [A, B, N, C0, W0]) blur(X, GW, GH, passes); if (WA) blur(WA, GW, GH, passes);
  // linked pass: the selection's share of all points, overall (s0) and per cell; a cell shows the link where its share is above s0
  let s0 = 1; if (WA) { let sl = 0, sa = 0; for (let q = 0; q < W0.length; q++) { sl += W0[q]; sa += WA[q]; } s0 = sa > 0 ? sl / sa : 1; }
  // the soft coverage: the weighted density against its 95th percentile (d = 1 is a dense area), coverage = 1 - exp(-2.5 d): dense areas are rich,
  // sparse ones thin, with no flat plateau
  const ramp = Ly.kind === 'companies' ? [2.5, 1.2] : [5, 0.9];   // roles: dense areas saturate, only the sparse edges thin; companies: the steeper ramp
  const dz = [...W0].filter((x) => x > 1e-3).sort((a, b) => a - b); if (!dz.length) return; const q95 = dz[Math.min(dz.length - 1, Math.floor(dz.length * 0.95))] || 1e-3;
  const band = Array.isArray(o.L) ? o.L : [o.L, o.L];
  const small = document.createElement('canvas'); small.width = GW; small.height = GH; const sg = small.getContext('2d'), img = sg.createImageData(GW, GH);
  for (let q = 0; q < N.length; q++) { const n = N[q]; if (n < 1e-4) continue;
    const lift = WA ? (WA[q] > 1e-6 ? W0[q] / WA[q] / s0 : 0) : 2, coverage = (1 - Math.exp(-ramp[0] * W0[q] / q95)) * (WA ? Math.max(0, Math.min(1, (lift - 1) / 1.5)) : 1), match = fit && !o.wt ? Math.min(1, 0.15 + 1.2 * n / Math.max(C0[q], 1e-6)) : 1;
    // where opposite hues cancel out (the mixed direction is short) the cell fades instead of turning grey
    const len = Math.hypot(A[q], B[q]) / n, h = (Math.atan2(B[q], A[q]) * 180 / Math.PI + 360) % 360, c = vivid(h, band[0], band[1], o.C);
    img.data[q * 4] = c[0]; img.data[q * 4 + 1] = c[1]; img.data[q * 4 + 2] = c[2]; img.data[q * 4 + 3] = Math.round(255 * o.strength * coverage ** ramp[1] * match * Math.min(1, 0.35 + len)); }
  sg.putImageData(img, 0, 0); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.globalAlpha = o.alpha ?? 1;
  ctx.globalCompositeOperation = o.additive ? 'lighter' : (o.op || 'source-over'); ctx.drawImage(small, 0, 0, W, H); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  if (!o.additive && !o.wt) lastField = { small, GW, GH, z: { ...st.z } };      // the main layer, which the hot and cold spots brighten
}
// favoured / pushed-away field: per screen cell, the share of entities in the top of your taste (green) and under a penalty (red);
// the fewer signals there are, the more it is blurred, so a thin profile shows as a soft haze and sharpens as you mark more
function drawTaste(Ly) {
  const n = Ly.n, fav = new Float32Array(n), dis = new Float32Array(n), GW = Math.round(72 * W / BW), GH = Math.round(51 * H / BH);
  const ent = (k) => { const e = Ly.ents[k]; const sc = e.idx.map((i) => [taste.pos[i] - taste.pen[i], taste.pen[i]]).sort((a, b) => b[0] - a[0]).slice(0, 3); return [sc.reduce((t, x) => t + x[0], 0) / sc.length, sc.reduce((t, x) => t + x[1], 0) / sc.length]; };
  const vals = []; for (let k = 0; k < n; k++) if (vis[k]) { if (!Ly.ents[k].idx.length) { fav[k] = -9; continue; } const [s0, p] = ent(k); fav[k] = s0; dis[k] = p; vals.push(s0); }
  vals.sort((a, b) => a - b); const cut = vals[Math.floor(vals.length * 0.85)] ?? 0, topv = vals[vals.length - 1] ?? 1;
  const G = grid(GW, GH, (k) => (taste.positive ? Math.max(0, Math.min(1, (fav[k] - cut) / Math.max(1e-6, topv - cut))) : 0)), R = grid(GW, GH, (k) => Math.min(1, Math.max(0, dis[k] - 0.02) / 0.1)), C = grid(GW, GH, () => 1);
  const passes = 2 + Math.max(0, 5 - Math.floor(taste.signals / 3)); blur(G, GW, GH, passes); blur(R, GW, GH, passes); blur(C, GW, GH, passes);
  for (const [A, rgb] of [[G, [47, 179, 107]], [R, [217, 83, 79]]]) {
    let mx = 0; for (let k = 0; k < A.length; k++) { A[k] = C[k] > 0.02 ? A[k] / C[k] : 0; mx = Math.max(mx, A[k]); } if (mx <= 0) continue;
    for (let k = 0; k < A.length; k++) A[k] /= Math.max(mx, 0.25);
    paint(g, A, GW, GH, rgb, (a) => Math.min(0.75, Math.pow(a, 0.8) * 0.75));
  }
}
// the lens can be switched off (lens size "off"): then the points in view stand in for it (the cards, the area panel, the link)
const lensOn = () => st.size > 0;
function inLens() {
  const Ly = lay(), r = st.size * BW, lx = sx(st.lens.x), ly = sy(st.lens.y), out = [], on = lensOn();
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; const X0 = sx(e.x), Y0 = sy(e.y), dx = X0 - lx, dy = Y0 - ly; if (on ? dx * dx + dy * dy <= r * r : X0 >= 0 && Y0 >= 0 && X0 <= W && Y0 <= H) out.push(k); });
  return out;
}
// what the lens is on: the neighbourhood most of its points belong to, with its words, fields and leanings
function renderArea(pool) {
  if (st.mode === 'geo') return renderGeoArea(pool);
  const Ly = lay(); if (Ly.past && pool.length) return renderPastArea(pool, Ly); if (!pool.length) { $('atlas-area').innerHTML = `<span class="atlas-note">${lensOn() ? L('Move the lens onto the map.', 'Die Lupe auf die Karte ziehen.') : L('Nothing in view.', 'Nichts im Blick.')}</span>`; return; }
  const c = new Map(); pool.forEach((k) => c.set(Ly.ents[k].c2, (c.get(Ly.ents[k].c2) || 0) + 1)); const h = Ly.hoods[[...c].sort((a, b) => b[1] - a[1])[0][0]];
  const hk = [...c].sort((a, b) => b[1] - a[1])[0][0], total = Ly.ents.filter((e, k) => e.c2 === hk && (perScope || vis[k])).length;
  const reg = Ly.regions[(Ly.ents.find((e) => e.c2 === hk) || Ly.ents[pool[0]]).c1], lean = leanText(h.lean);   // the region of the neighbourhood named (by function: its family)
  $('atlas-area').innerHTML = `<span class="atlas-note">${L('This area', 'Dieser Bereich')}${st.mode === 'roles' && reg && reg !== h ? ' · ' + esc(nameOf(reg)) : ''}</span><b>${esc(nameOf(h))}</b><span class="atlas-note">${esc(h.words.join(' · '))}</span>`
    + `<span>${h.fields.length ? esc(h.fields.map(fieldLabel).join(', ')) + ' · ' : ''}${total.toLocaleString()} ${st.mode === 'roles' ? L('roles in the neighbourhood', 'Stellen in der Nachbarschaft') : L('companies in the group', 'Firmen in der Gruppe')}, ${pool.length} ${L('in the lens', 'in der Lupe')}</span>`
    + (lean.length ? `<span class="lean">${L('Leans to: ', 'Neigt zu: ')}${esc(lean.join(' · '))}</span>` : '') + (TL ? tlAreaHtml(pool) : '');
}
let rngState = 7; const rnd = () => (rngState = (rngState * 16807) % 2147483647) / 2147483647;
// the view on the visible roles (one map): the 2nd to 98th percentile of their positions (outliers left out), 6 % padding on each
// side, zoomed so that box fills the map box; the lens moves to its centre. Fewer than 10 visible roles: the whole map
function fitTo() {
  if (st.mode === 'geo') return fitGeo();
  const Ly = lay(), xs = [], ys = [];
  Ly.ents.forEach((e, k) => { if (Ly.past || (st.mode === 'roles' ? visibleRoles(e).length : (vis && vis[k]))) { xs.push(e.x); ys.push(e.y); } });
  if (xs.length < 5) { st.z = { s: 1, cx: 0.5, cy: 0.5 }; st.lens = { x: 0.5, y: 0.5 }; return; }
  const pct = (a, p) => { const q = [...a].sort((u, v) => u - v); return q[Math.min(q.length - 1, Math.floor(p * q.length))]; };
  const co = st.mode === 'companies', lo = 0,   // every point inside the frame (roles included)
     x0 = pct(xs, lo), x1 = pct(xs, 1 - lo), y0 = pct(ys, lo), y1 = pct(ys, 1 - lo);   // companies: all of them (their groups sit apart)
  const pad = 1.16, bw = (x1 - x0) * pad,   // about 7-8 % of empty space on every side, all points inside
     bh = (y1 - y0) * pad, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  // the lens goes to the visible point nearest the middle: on a map of separate islands the middle itself can be empty
  let best = 0, bd = Infinity; xs.forEach((x, i) => { const d = (x - cx) ** 2 + (ys[i] - cy) ** 2; if (d < bd) { bd = d; best = i; } });
  // the zoom buttons cover a strip at the right edge (8 + 30 px + a margin): the fitted points stay left of it, so a tap on a dot never
  // lands on a button (phones: the first role of the list sat under the zoom column and could not be tapped)
  const zr = Math.min(0.3, 46 / Math.max(1, W)), s1 = Math.max(minZoom(), Math.min(24, W * (1 - zr) / (BW * bw), H / (BH * bh)));   // the canvas may be wider or taller than the map box: the visible span is W / (s BW) by H / (s BH)
  st.fitS = s1; st.z = { s: s1, cx: s1 > 1 ? cx + zr / 2 / s1 * (W / BW) : cx, cy }; st.lens = { x: xs[best], y: ys[best] };
}
// the view after a filter or a switch: fitted to the visible roles or companies (one map), else the whole map (as per_scope always did)
const fitOrWhole = () => { if (!perScope || st.mode === 'geo') fitTo(); else st.z = { s: 1, cx: 0.5, cy: 0.5 }; };
function resample() {
  if (st.mode === 'geo') draw(); else { sizeCanvas(); prepare(THEMES[themeFor()]); }   // refreshes which entities are visible under the current filters (the picture follows in the draw at the end)
  // the geography's cards: the companies (their roles are on their cards; places are not drawn)
  if (st.mode === 'geo') { const Lg = lay(), inView = !lensOn() && geoLook() !== 'areas' && geo.viewLy === Lg && geo.viewKs, pool = (inView ? geo.viewKs.slice() : inLens()).filter((k) => !Lg.ents[k].place), wOf2 = (e) => visibleRoles(e).length; { const sorted = pool.sort((a, b) => wOf2(Lg.ents[b]) - wOf2(Lg.ents[a])), sl = new Set(); st.sample = (inView ? sorted.filter((k) => { const sg = Lg.ents[k].slug; if (sl.has(sg)) return false; sl.add(sg); return true; }) : sorted).slice(0, inView ? 12 : 8); } renderArea(pool); renderList(); draw(); return; }
  const Ly = lay(), pool = inLens(), per = new Map(); pool.forEach((k) => { const c = st.mode === 'roles' ? (Ly.past ? '' : rows[Ly.ents[k].idx[0]][2]) : Ly.ents[k].name; per.set(c, (per.get(c) || 0) + 1); });
  // weighted draw without replacement: roles by 1/sqrt(roles of that employer in the lens), at most 2 per employer; companies all alike
  const out = [], taken = new Map(), w = pool.map((k) => (st.mode === 'roles' && !Ly.past ? 1 / Math.sqrt(per.get(rows[Ly.ents[k].idx[0]][2])) : 1));
  for (let n = 0, guard = 0; n < 8 && pool.length && guard < 200; n++, guard++) {
    let tot = 0; w.forEach((x) => { tot += x; }); if (tot <= 0) break; let t = rnd() * tot, q = 0; for (; q < w.length - 1; q++) { t -= w[q]; if (t <= 0) break; }
    const c = st.mode === 'roles' && !Ly.past ? rows[Ly.ents[pool[q]].idx[0]][2] : ''; if (st.mode === 'roles' && !Ly.past && (taken.get(c) || 0) >= 2) { w[q] = 0; n--; continue; } taken.set(c, (taken.get(c) || 0) + 1); out.push(pool[q]); w[q] = 0;
  }
  // linked: the lens's linked points, heaviest first (the list is sorted by weight); else the weighted sample above
  const lw = linkWeights(Ly), wp = lw ? pool.filter((k) => lw[k] > 0).sort((a, b) => lw[b] - lw[a]) : [];
  st.sample = wp.length ? wp.slice(0, 8) : out; renderArea(pool); renderList(); draw();
}
// ---- the link between the two views. The selection is what the lens holds (the visible points), or the point whose card is open.
// Roles -> companies: a company's n = the selected roles it has, N = its visible open roles, w = sqrt(n * n / N) (big hirers and
// specialists both show). Companies -> roles: every visible role of a company in the selection gets 1 / sqrt(N), so one big employer
// does not flood the view. The weights are kept by identity (a role's row, a company's slug), so moving the lens in the target view
// does not change them; a filter change rebuilds them (linkBuild). No open roles at all: the companies nearest by profile light up.
const coName = (c) => shortName(coBy.has(c) ? coBy.get(c).name : c);
// no lens (the default) and no point picked: there is no selection to carry to the other view (the whole view is not a selection)
const selNow = () => { const Ly = lay(); return sel && sel.ly === Ly && vis[sel.k] ? { keys: [sel.k], picked: true } : lensOn() ? { keys: inLens(), picked: false } : null; };
const linkOn = () => !!$('atlas-linked') && $('atlas-linked').checked;
// the companies nearest to the selected ones (cosine of their profile vectors; the selection's own companies left out), the top 12 weighted
function simBuild(o) { const cen = new Float32Array(D), srcs = new Set(o.src); let m = 0;
  for (const c of o.src) { const e = coBy.get(c); if (e && e.vec) { m++; for (let d = 0; d < D; d++) cen[d] += e.vec[d]; } }
  o.n = o.src.length; if (!m) return o;
  const v = unit(cen), sc = []; for (const e of coEnts) { if (srcs.has(e.slug)) continue; let s = 0; for (let d = 0; d < D; d++) s += v[d] * e.vec[d]; if (s > 0) sc.push([s, e]); }
  sc.sort((a, b) => b[0] - a[0]); const top = sc.slice(0, 12); if (!top.length) return o; const mx = top[0][0];
  for (const [s, e] of top) o.wCo.set(e.slug, s / mx); o.top = top.map(([s, e]) => [coName(e.slug), 0, 0, s / mx]); return o; }
// the weights of a link (o: {from, src, picked, sim, to}; src: the selected roles' rows or companies' slugs), with the current filters
function linkBuild(o) { o.wCo = new Map(); o.wRole = new Map(); o.info = new Map(); o.top = []; o.maxShare = 0;
  if (o.sim) simBuild(o);
  else if (o.from === 'roles') { const rs = o.src.filter(roleVisible), n = new Map(); o.n = rs.length;
    for (const i of rs) { const c = rows[i][4]; if (coBy.has(c)) n.set(c, (n.get(c) || 0) + 1); }
    let mx = 0; for (const [c, nc] of n) { const N = visibleRoles(coBy.get(c)).length; if (!N) continue; const w = Math.sqrt(nc * nc / N); o.info.set(c, { n: nc, N, w }); mx = Math.max(mx, w); }
    for (const [c, v] of o.info) o.wCo.set(c, v.w / mx);
    o.top = [...o.info].sort((a, b) => b[1].w - a[1].w).map(([c, v]) => [coName(c), v.n, v.N, v.w / mx]); }
  else if (o.to === 'geo') { o.src.forEach((c) => { if (coBy.has(c)) o.wCo.set(c, 1); }); o.n = o.wCo.size; o.top = [...o.wCo.keys()].map((c) => [coName(c), 0, 0, 1]); }   // companies to the map: the selected ones light up
  else { const cs = o.src.filter((c) => coBy.has(c)).map((c) => [c, visibleRoles(coBy.get(c))]).filter((x) => x[1].length); o.n = cs.length;
    let mx = 0, tot = 0; for (const [, vr] of cs) { mx = Math.max(mx, 1 / Math.sqrt(vr.length)); tot += Math.sqrt(vr.length); }
    for (const [, vr] of cs) for (const i of vr) o.wRole.set(i, (1 / Math.sqrt(vr.length)) / mx);
    if (cs.length) o.maxShare = Math.max(...cs.map((x) => Math.sqrt(x[1].length))) / tot;
    o.top = cs.sort((a, b) => b[1].length - a[1].length).map(([c, vr]) => [coName(c), vr.length, vr.length, (1 / Math.sqrt(vr.length)) / mx]); }
  const ws = [...o.wCo.values(), ...o.wRole.values()].filter((w) => w > 0); o.lit = ws.length; o.empty = !ws.length; return o; }
// the link from the selection (src: keys of the current view's points) to the other view. No company of the selection has open roles:
// the same view, the companies nearest to them light up
function linkNew(from, to, src) { const Ly = lay(); if (Ly.past || !src.keys.length) return null;
  const f = from === 'geo' ? 'companies' : from;   // a point of the geography: a company's link as companies (a place has none, so it is left out)
  const o = { from: f, to, picked: src.picked, src: src.keys.map((k) => (from === 'roles' ? Ly.ents[k].idx[0] : Ly.ents[k].slug)).filter((x) => x != null) };
  if (f === 'companies' && to === 'roles' && !o.src.some((c) => coBy.has(c) && visibleRoles(coBy.get(c)).length)) { o.to = 'companies'; o.sim = true; }
  return linkBuild(o); }
// the weight of each visible point of the target view (0: dimmed); null when no link applies here
function linkWeights(Ly) { if (hk.mask && !Ly.past && st.mode !== 'geo') { const lw = new Float32Array(Ly.n); Ly.ents.forEach((e, k) => { lw[k] = vis[k] && hk.mask.has(e.id) ? 1 : 0; }); return lw; }   // a module's focus (hook setMask)
  if (!lnk || lnk.empty || Ly.past || lnk.to !== st.mode) return null; const lw = new Float32Array(Ly.n), roles = st.mode === 'roles';
  Ly.ents.forEach((e, k) => { if (!vis[k]) return; if (e.place) { lw[k] = -1; return; } const w = roles ? lnk.wRole.get(e.idx[0]) : lnk.wCo.get(e.slug); lw[k] = w || 0; }); return lw; }
// the view on the linked points: the 2nd to 98th percentile by weight (6 % padding as fitTo), the lens on the linked point nearest their centre
function fitLinked() { if (st.mode === 'geo') return fitGeo(); const P = prepare(THEMES[themeFor()]), Ly = P.Ly, lw = P.lw; if (!lw) return fitOrWhole();
  const pts = []; Ly.ents.forEach((e, k) => { if (lw[k] > 0) pts.push([e.x, e.y, lw[k]]); }); if (!pts.length) return fitOrWhole();
  const wp = (j, p) => { const a = pts.map((q) => [q[j], q[2]]).sort((u, v) => u[0] - v[0]), tot = a.reduce((t, q) => t + q[1], 0); let c = 0; for (const [v, w] of a) { c += w; if (c >= p * tot) return v; } return a[a.length - 1][0]; };
  const x0 = wp(0, 0.02), x1 = wp(0, 0.98), y0 = wp(1, 0.02), y1 = wp(1, 0.98), bw = (x1 - x0) * 1.12, bh = (y1 - y0) * 1.12;
  let s = Math.min(24, bw > 0 ? 1 / bw : 24, bh > 0 ? 1 / bh : 24); if (pts.length < 5) s = Math.min(s, 6);
  st.z = { s: Math.max(1, s), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  const tw = pts.reduce((t, q) => t + q[2], 0), mx = pts.reduce((t, q) => t + q[0] * q[2], 0) / tw, my = pts.reduce((t, q) => t + q[1] * q[2], 0) / tw;
  let best = pts[0], bd = Infinity; for (const q of pts) { const d = (q[0] - mx) ** 2 + (q[1] - my) ** 2; if (d < bd) { bd = d; best = q; } }
  st.lens = { x: best[0], y: best[1] }; }
// switch the view. With Linked on (or a card's button, its point being the selection) the selection carries over as the link, and the
// new view is fitted to the linked points; otherwise the view switches as before. The link is built before the switch, from the old view.
function goView(to, keys = null, picked = false) {
  if (to === 'geo' && !GEO) { $('atlas-status').textContent = pick('Loading the map…', 'Lade die Karte …'); geoLoad().then(() => { if (GEO) goView(to, keys, picked); else $('atlas-status').textContent = pick('The map could not be loaded.', 'Die Karte konnte nicht geladen werden.'); }); return; }
  const from = st.mode, sp = keys ? { keys, picked } : (to !== from && linkOn() ? selNow() : null), next = sp ? linkNew(from, to, sp) : null, mode = next ? next.to : to;
  viewChange(() => { lnk = next; st.mode = mode; mount.querySelectorAll('#atlas-mode button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.m === mode)));
    updateModeHeader(); st.open.clear(); st.sample = []; if (lnk) fitLinked(); else fitOrWhole(); resample(); }); }
// a card's button: its point is the selection, and the view switches to the other one
function linkFromCard() { const Ly = lay(); if (!sel || sel.ly !== Ly || !vis[sel.k] || Ly.past) return; goView(st.mode === 'roles' ? 'companies' : 'roles', [sel.k], true); }
// a company's open roles in the link (roles -> companies only): n of N, for the cards
const linkInfo = (e) => (lnk && lnk.info && lnk.to === 'companies' && st.mode === 'companies' ? lnk.info.get(e.slug) || null : null);
const linkRoleTag = (i) => (lnk && !lnk.empty && lnk.to === 'roles' && st.mode === 'roles' && lnk.wRole.get(i) > 0 ? ` · ${L('from an employer in the selection', 'von einem Arbeitgeber der Auswahl')}` : '');
// the banner's text: what the link is, and the heaviest three of it
// (L() gives markup for the two languages: the names are escaped here, the rest is as L() gives it)
function linkText(o) {
  if (o.empty) return L('Nothing in the selection to link', 'Im Ausschnitt ist nichts zu verknüpfen');
  const top = o.top.slice(0, 3).map(([c, n, N]) => esc(c) + (o.from === 'roles' && !o.sim ? ` ${n} ${L('of', 'von')} ${N}` : o.from === 'companies' && !o.sim && o.to !== 'geo' ? ` ${N}` : '')).join(' · ') + (o.top.length > 3 ? ' …' : '');
  let head;
  if (o.sim) { const nm = o.picked ? esc(coName(o.src[0])) : '';
    head = o.picked ? L(`No open roles at ${nm} — showing similar companies`, `Keine offenen Stellen bei ${nm} — ähnliche Firmen`) : L(`None of the ${o.n} companies in your lens has open roles — showing similar companies`, `Keine der ${o.n} Firmen in Ihrer Lupe hat offene Stellen — ähnliche Firmen`); }
  else if (o.from === 'roles') head = o.picked ? L('Companies hiring for this role', 'Firmen, die diese Stelle besetzen') : L(`Companies hiring for the ${o.n} roles in your lens`, `Firmen mit den ${o.n} Stellen in Ihrer Lupe`);
  else if (o.to === 'geo') head = o.picked ? L('Where this company is', 'Wo diese Firma ist') : L(`Where the ${o.n} companies in your lens are`, `Wo die ${o.n} Firmen in Ihrer Lupe sind`);
  else head = o.picked ? L('Roles at this company', 'Stellen dieser Firma') : L(`Roles at the ${o.n} companies in your lens`, `Stellen bei den ${o.n} Firmen in Ihrer Lupe`);
  return [head, top].filter(Boolean).join(' · '); }
function renderBanner() { const on = !!lnk && lnk.to === st.mode && !lay().past; banner.hidden = !on; if (!on) return;
  const t = esc(pick('Clear the link', 'Verknüpfung lösen')); banner.innerHTML = `<span>${linkText(lnk)}</span><button type="button" class="atlas-banner-x" aria-label="${t}" title="${t}">×</button>`; }

// ---- the cards: a role or a company, closed (a few lines) or open (everything we hold)
const levelName = (k) => { const b = cfg.levels.find((x) => x.code === ix.levels[k]); return b ? pick(b.label.en, b.label.de) : ''; };
const shards = new Map();
const shard = (id) => { const k = id.slice(0, 2); if (!shards.has(k)) shards.set(k, fetch(dataUrl('jobs-desc-' + k + '.json')).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))); return shards.get(k); };
const voteHtml = (id) => !SHAPE ? '' : `<div class="atlas-vote">${[[-1, '▼'], [0, '●'], [1, '▲']].map(([x, gl]) => `<button type="button" data-v="${x}" class="${ratings[id] && ratings[id].vote === x ? 'on' : ''}" aria-pressed="${ratings[id] && ratings[id].vote === x}">${gl}</button>`).join('')}</div>`;
const snip = (t, n) => { t = (t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n).replace(/\s\S*$/, '') + '…' : t; };
// the badge of a new role in the lens list: "new today", "this week", "this month" (none when older or unknown)
const newBadge = (i) => { const a = AGE[i], t = a < 1 ? L('new today', 'neu heute') : a < 7 ? L('this week', 'diese Woche') : a < 30 ? L('this month', 'diesen Monat') : ''; return t ? ` <span class="atlas-new">${t}</span>` : ''; };
function cardHtml(k) {
  const e = lay().ents[k]; if (!e) return '';   // an index of another layer (the geography swapped its scope while the list was being built): no card
  const open = st.open.has(e.id);
  if (e.past) return tlCardHtml(k, e);
  if (e.place) return placeCardHtml(k, e);
  if (st.mode === 'roles') { const i = e.idx[0], r = rows[i], reg = ix.regions[ix.attrs[i][3]] || '';
    return `<li class="atlas-item${open ? ' open' : ''}" data-k="${k}" data-id="${e.id}"><button type="button" class="hd" aria-expanded="${open}">${esc(r[1])}${newBadge(i)}</button><div class="m">${coHtml(r[2])}${reg ? ' · ' + esc(reg) : ''}${ix.attrs[i][1] ? ' · ' + esc(levelName(ix.attrs[i][1])) : ''}${linkRoleTag(i)}</div>${roleTags(e.id)}<div class="snip"></div><div class="more"></div>${voteHtml(e.id)}</li>`; }
  const co = coRows[e.slug] || [e.about || ''];
  const desc = (isDe() && co[1]) ? co[1] : (co[0] || co[2] || e.about || '');
  const cti = CT ? coInfo(e.slug, 'type') : null, cv = CT && CT.ids && CT.ids[e.slug];
  const archName = cti ? pick(cti.label.en, cti.label.de) + (cv && CSTAGE.get(cv[5]) && cv[5] !== 'unknown' ? ' · ' + pick(CSTAGE.get(cv[5]).label.en, CSTAGE.get(cv[5]).label.de) : '') : ((isDe() && co[4]) ? co[4] : (co[3] || ''));
  const archCol = cti ? cti.color : (co[5] || '#64748b');
  const loc = co[6] || '';
  const carUrl = co[7] || '';
  const webUrl = co[8] || '';
  const tags = co[9] || [];
  const tracked = !!co[11];
  const vr = visibleRoles(e), lk = linkInfo(e);
  const flds = ix.fields.map((f, q) => [f, e.f[q]]).filter((x) => x[1] >= 0.25).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => fieldLabel(x[0]));
  const facts = [loc && `📍 ${loc}`, archName && `🏛 ${archName}`, tracked && `✓ ${pick('Tracked ATS', 'Überwachtes Portal')}`, ...tags.slice(0, 3).map((t) => `#${t}`)].filter(Boolean);

  return `<li class="atlas-item${open ? ' open' : ''}" data-k="${k}" data-id="${e.id}">`
    + `<button type="button" class="hd" aria-expanded="${open}">${coLogo(e.slug, e.name)}${coHtml(e.name)}${archName ? ` <span class="atlas-tag-tier" style="background:${archCol}">${esc(archName)}</span>` : ''}${tracked ? ` <span class="atlas-badge-tracked">● ${L('Tracked', 'Überwacht')}</span>` : ''}</button>`
    + `<div class="m">${loc ? esc(loc) + ' · ' : ''}${lk ? `<span class="co-has-roles">${lk.n} ${L('of', 'von')} ${lk.N} ${L('roles in the selection', 'Stellen in der Auswahl')}</span>` : vr.length ? `<span class="co-has-roles">${vr.length} ${rolesW(vr.length)}</span>` : `<span class="co-no-roles">${L('No open roles found', 'Keine offenen Stellen gefunden')}</span>`}${flds.length ? ' · ' + esc(flds.join(', ')) : (e.field ? ' · ' + esc(e.field) : '')}</div>`
    + `<div class="snip">${esc(snip(desc, 170))}</div>`
    + `<div class="more">`
    + (facts.length ? `<div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</div>` : '')
    + (desc ? `<div class="txt" tabindex="0">${esc(desc)}</div>` : '')
    + `<div class="links">${companyLink(e.slug) ? `<a class="link" href="${companyLink(e.slug)}">${L('Company page →', 'Firmenseite →')}</a>` : ''}${carUrl ? `<a class="link" href="${esc(carUrl)}" target="_blank" rel="noopener">${L('Careers page ↗', 'Karriereseite ↗')}</a>` : (webUrl ? `<a class="link" href="${esc(webUrl)}" target="_blank" rel="noopener">${L('Website ↗', 'Webseite ↗')}</a>` : '')}</div>`
    + (vr.length ? `<div class="atlas-note" style="margin-top:6px;"><strong>${L('Open roles here:', 'Offene Stellen hier:')}</strong><ul class="co-roles">${vr.slice(0, 12).map((i) => `<li><a class="link" href="${roleLink(ix.ids[i], rows[i][3])}">${esc(rows[i][1])}</a>${ix.attrs[i][1] ? ' · ' + esc(levelName(ix.attrs[i][1])) : ''}</li>`).join('')}${vr.length > 12 ? `<li class="atlas-note">+ ${vr.length - 12} ${L('more roles', 'weitere Stellen')}</li>` : ''}</ul></div>` : `<p class="atlas-note" style="margin-top:6px;">${L('No open roles found.', 'Keine offenen Stellen gefunden.')}</p>`)
    + `</div>${voteHtml(e.id)}</li>`;
}
async function fillRole(li) {
  const e = lay().ents[+li.dataset.k]; if (e.past) return tlFill(li, e); if (st.mode !== 'roles') return; const id = e.id, d = (await shard(id))[id], box = li.querySelector('.more'), i = e.idx[0], row = rows[i];
  li.querySelector('.snip').textContent = d && d.x ? snip(d.x.replace(/^Back to all jobs\s*/i, ''), 200) : '';
  if (!li.classList.contains('open') || box.dataset.ready) return; box.dataset.ready = '1';
  const text = d && d.x ? d.x.replace(/\n{3,}/g, '\n\n').trim() : '';
  box.innerHTML = `<div class="facts">${[d && d.l, d && d.r, d && (d.tg || []).join(' · '), d && d.d && 'listed ' + d.d].filter(Boolean).map((f) => `<span>${esc(f)}</span>`).join('')}</div>`
    + (text ? `<div class="txt" tabindex="0">${esc(text)}</div>` : `<p class="atlas-note">${L('No description was saved for this role.', 'Für diese Stelle wurde keine Beschreibung gespeichert.')}</p>`)
    + (() => { const dups = ix.dupsOf(i), nb = ix.nbOf(i).slice(0, 5);
        return (dups.length ? `<p class="atlas-note">${L(`Also listed ${dups.length} more time${dups.length > 1 ? 's' : ''}`, `Noch ${dups.length}-mal ausgeschrieben`)}: ${dups.slice(0, 4).map((j) => esc(cleanCo(rows[j][2]) + (ix.regions[ix.attrs[j][3]] ? ' · ' + ix.regions[ix.attrs[j][3]] : ''))).join(', ')}</p>` : '')
          + (nb.length ? `<div class="atlas-note">${L('Similar roles:', 'Ähnliche Stellen:')}<ul class="co-roles">${nb.map((x) => `<li><a class="link" href="${roleLink(ix.ids[x.i], rows[x.i][3])}">${esc(rows[x.i][1])}</a> · ${coHtml(rows[x.i][2])}</li>`).join('')}</ul></div>` : ''); })()
    + `<div class="links"><a class="link" href="${roleLink(id, rows[i][3])}">${cfg.role_url ? L('Full role page →', 'Ganze Stellenseite →') : L('Details in the job list →', 'Details in der Stellenliste →')}</a>${d && companyLink(d.cs) ? `<a class="link" href="${companyLink(d.cs)}">${L('About ' + row[2] + ' →', 'Über ' + row[2] + ' →')}</a>` : ''}<a class="link" href="${esc(row[3])}" target="_blank" rel="noopener">${L('Apply ↗', 'Bewerben ↗')}</a></div>`;
}
function renderList() {
  if (hk.own && st.mode !== 'geo') { $('atlas-list').innerHTML = ''; return; }   // a module shows its own list (hook own): no cards here, no description shards fetched
  if (!rowsReady && st.mode === 'roles') { $('atlas-list').innerHTML = `<li class="atlas-note">${L('Loading the roles…', 'Lade die Stellen …')}</li>`; return; }
  $('atlas-list').innerHTML = st.sample.map(cardHtml).join('') || `<li class="atlas-note">${L('Nothing in the lens with these filters. Move it or make it larger.', 'Nichts in der Lupe mit diesen Filtern. Verschieben oder vergrößern Sie sie.')}</li>`;
  $('atlas-list').querySelectorAll('.atlas-item').forEach(fillRole);
}
// ---- the timeline: the scrubber, the map at a past time, the hot and cold spots, the cards of past roles
const nameShards = new Map();
// a record's title and company, from its names shard (loaded when first needed; the card fills in when it arrives)
function tlNamesOf(r) { const s = Math.floor(r / TL.shard), k = String(s).padStart(3, '0'); if (!nameShards.has(k)) nameShards.set(k, fetch(dataUrl('match/role-timeline-names-' + k + '.json')).then((x) => (x.ok ? x.json() : [])).catch(() => [])); return nameShards.get(k).then((a) => a[r - s * TL.shard] || ['', '']); }
const isoWeek = (d) => { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3); const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 4)); return 1 + Math.round(((t - y) / 864e5 - 3 + ((y.getUTCDay() + 6) % 7)) / 7); };
// a time (minutes after t0) as a date, with the time of day when asked. A time of day is Berlin time (Europe/Berlin,
// summer time included, zone shown: 'CET' / 'MEZ'); a date alone stays the UTC day, like the day/week/month steps
const tlDate = (t, time = false) => new Intl.DateTimeFormat(isDe() ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', ...(time ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short', timeZone: 'Europe/Berlin' } : { timeZone: 'UTC' }) }).format(new Date(TL.t0 + t * 60000));
// the scrubber's label: "26 Oct 2026, 14:00" (rounds), "26 Oct 2026" (days), "Week 44, 2026", "October 2026"
const tlLabel = (t) => { const d = new Date(TL.t0 + t * 60000), k = TL.kind; return k === 'week' ? `${pick('Week', 'KW')} ${isoWeek(d)}, ${d.getUTCFullYear()}` : k === 'month' ? new Intl.DateTimeFormat(isDe() ? 'de-DE' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d) : tlDate(t, k === 'round'); };
const tlDates = (e) => `${pick('first seen', 'erstmals gesehen')} ${tlDate(e.fa)} · ${e.la >= TL.end ? pick('still listed', 'noch ausgeschrieben') : `${pick('last seen', 'zuletzt gesehen')} ${tlDate(e.la)}`}`;
// the atlas's filters on a record: its scope bit (the Where filter) and its field bits (the chips; any of them)
const tlFilt = () => { let m = 0; for (const f of st.fields) { const q = TL.fields.indexOf(f); if (q >= 0) m |= 1 << q; } const b = cfg.scopes[st.scope] ? TL.scopes.indexOf(cfg.scopes[st.scope].id) : -1; return { bit: b, on: st.fields.size > 0, mask: m }; };
const tlOk = (r, f) => (f.bit < 0 || (TLS[r] >> f.bit & 1) === 1) && (!f.on || (TLG[r] & f.mask) !== 0);
// the new and gone counts look back 4 weeks (or half the span when it is shorter)
const tlWin = () => Math.min(28 * DAY, (TL.end - TL.start) / 2);
// the map at a time: the records on the board then, and the embers (last seen up to 30 days before). A layer like the roles layer,
// read from the timeline: its entities have no role index, carry their first and last seen times, their age and weight
function tlLayer(tm) { const key = tm + '|' + st.scope + '|' + [...st.fields].join(), f = tlFilt(); if (tlLast && tlLast.key === key) return tlLast.ly;
  const ents = []; for (let r = 0; r < TLN; r++) { const fa = TLF[r], la = TLL[r]; if (fa > tm || TLX[r] === 0xFFFF || la < tm - EMBER || !tlOk(r, f)) continue; const live = la >= tm, a = (tm - fa) / DAY;
    ents.push({ id: 'tl:' + r, rec: r, past: true, idx: [], x: TLX[r] / 65535, y: TLY[r] / 65535, c1: TLC[r], c2: 0, fa, la, a, w: live ? wAge(a) : 0, ember: !live, ea: live ? 1 : 0.5 * (1 - (tm - la) / EMBER) }); }
  const ly = { kind: 'roles', past: true, ents, n: ents.length, regions: LAY.roles.regions, hoods: [], links: [], placed: 0 }; tlLast = { key, ly }; return ly; }
// the scrubber: a step is a time; setScrub moves the map there (the last step is now)
function setScrub(i) { if (!TL) return; scrub.idx = Math.max(0, Math.min(TL.steps.length - 1, i)); scrub.tm = TL.steps[scrub.idx]; st.sample = []; rngState = 7; resample(); }
function tlShow() { const sl = $('atlas-time'), n = TL.steps.length - 1; if (sl.max !== String(n)) sl.max = n; if (+sl.value !== scrub.idx) sl.value = scrub.idx; $('atlas-tlabel').textContent = tlLabel(scrub.tm) + (scrub.idx === n ? ' · ' + pick('Now', 'Jetzt') : ''); $('atlas-scrub').hidden = st.mode !== 'roles'; }
function tlStop() { if (tlTimer) { clearInterval(tlTimer); tlTimer = null; } const b = $('atlas-play'); b.textContent = '▶'; b.setAttribute('aria-label', pick('Play', 'Abspielen')); }
// play: one step every 800 ms until the end (from the start when it is at the end already)
function tlPlay() { if (tlTimer) return tlStop(); const n = TL.steps.length - 1; if (scrub.idx >= n) setScrub(0); const b = $('atlas-play'); b.textContent = '❚❚'; b.setAttribute('aria-label', pick('Pause', 'Pause'));
  tlTimer = setInterval(() => { setScrub(scrub.idx + 1); if (scrub.idx >= n) tlStop(); }, 800); }
// the region most of the pool belongs to (-1: none)
function domC1(pool) { const Ly = lay(), m = new Map(); pool.forEach((k) => { const c = Ly.ents[k].c1; m.set(c, (m.get(c) || 0) + 1); }); return m.size ? [...m].sort((a, b) => b[1] - a[1])[0][0] : -1; }
// one region at the scrubbed time: new and gone in the window, and 12 weekly bins (newest first) of new minus gone
function tlChange(c) { const f = tlFilt(), tm = scrub.tm, win = tlWin(), wk = 7 * DAY, bins = Array.from({ length: 12 }, () => ({ n: 0, g: 0 })); let nw = 0, gw = 0;
  for (let r = 0; r < TLN; r++) { const fa = TLF[r], la = TLL[r]; if (TLC[r] !== c || fa > tm || !tlOk(r, f)) continue;
    const kn = Math.floor((tm - fa) / wk); if (kn < 12) bins[kn].n++; if (tm - fa < win) nw++;
    if (la <= tm && la < TL.end) { const kg = Math.floor((tm - la) / wk); if (kg < 12) bins[kg].g++; if (tm - la < win) gw++; } }
  return { nw, gw, bins: bins.slice(0, Math.max(1, Math.min(12, Math.floor((TL.end - TL.start) / wk)))) }; }
// the area panel's line for the lens region: the change over the last 4 weeks, and a small chart of the weekly change (oldest left)
function tlAreaHtml(pool) { const c = domC1(pool); if (c < 0) return ''; const s = tlChange(c), days = Math.round(tlWin() / DAY), nb = s.bins.length, mx = Math.max(1, ...s.bins.map((b) => Math.abs(b.n - b.g))), sl = 120 / nb, bw = sl * 0.6;
  const bars = s.bins.slice().reverse().map((b, i) => { const d = b.n - b.g, h = Math.abs(d) / mx * 11; return d ? `<rect x="${(i * sl + (sl - bw) / 2).toFixed(1)}" y="${(d > 0 ? 12 - h : 12).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" style="fill:var(${d > 0 ? '--accent-text' : '--muted'})"/>` : ''; }).join('');
  return `<div class="chg"><span>${L(`${days === 28 ? 'Last 4 weeks' : `Last ${days} days`}: +${s.nw} first seen, −${s.gw} no longer seen`, `${days === 28 ? 'Letzte 4 Wochen' : `Letzte ${days} Tage`}: +${s.nw} erstmals gesehen, −${s.gw} nicht mehr gesehen`)}</span><svg class="atlas-chart" viewBox="0 0 120 24" role="img" aria-label="${esc(pick('Weekly change', 'Wöchentliche Veränderung'))}"><line x1="0" y1="12" x2="120" y2="12" style="stroke:var(--line)" stroke-width="1"/>${bars}</svg></div>`; }
// the lens on the past map: the region of most of its roles, and how many were on the board then
function renderPastArea(pool, Ly) { const c = domC1(pool), rg = c < Ly.regions.length ? nameOf(Ly.regions[c]) : pick('Other', 'Andere');
  $('atlas-area').innerHTML = `<span class="atlas-note">${L('This area, then', 'Dieser Bereich, damals')}</span><b>${esc(rg)}</b><span>${pool.length} ${L('in the lens, on the board then', 'in der Lupe, damals ausgeschrieben')}</span>` + tlAreaHtml(pool); }
// a past role in the lens list and on its card: the title and company come from the names shard, read-only (no marks)
function tlCardHtml(k, e) { return `<li class="atlas-item" data-k="${k}" data-id="${e.id}"><div class="t tl-t">…</div><div class="m tl-c"></div><div class="m">${esc(tlDates(e))}</div></li>`; }
function tlFill(host, e) { tlNamesOf(e.rec).then(([t, c]) => { if (host.dataset.id !== e.id) return; const a = host.querySelector('.tl-t'), b = host.querySelector('.tl-c'); if (a) a.textContent = t || pick('(no name saved)', '(kein Name gespeichert)'); if (b) b.textContent = c || ''; }); }
// hot and cold spots: per cell of the colour field's grid, the roles first seen in the window minus those no longer seen, over the roles on
// the board (+10 damps small areas), blurred like the colour field. Warm where the board grows, cool where it shrinks
// a CSS colour as [r, g, b] (the canvas normalises it to #rrggbb or rgba(...))
const rgbOf = (col) => { const c = document.createElement('canvas').getContext('2d'); c.fillStyle = col; const v = c.fillStyle; return v[0] === '#' ? [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)) : (v.match(/\d+/g) || [0, 0, 0]).slice(0, 3).map(Number); };
function heatField(ctx, ff, T, bg) { const GW = Math.round(96 * ff * W / BW), GH = Math.round(68 * ff * H / BH), n = GW * GH, f = tlFilt(), tm = scrub.tm, win = tlWin();
  const N = new Float32Array(n), G = new Float32Array(n), S = new Float32Array(n);
  for (let r = 0; r < TLN; r++) { const fa = TLF[r], la = TLL[r]; if (fa > tm || TLX[r] === 0xFFFF) continue; const inS = la >= tm, inN = fa > tm - win, inG = la > tm - win && la <= tm && la < TL.end;
    if (!(inS || inN || inG) || !tlOk(r, f)) continue;
    const X0 = sx(TLX[r] / 65535) / W, Y0 = sy(TLY[r] / 65535) / H; if (X0 < 0 || X0 >= 1 || Y0 < 0 || Y0 >= 1) continue;
    const q = Math.floor(Y0 * GH) * GW + Math.floor(X0 * GW); if (inS) S[q]++; if (inN) N[q]++; if (inG) G[q]++; }
  const passes = Math.max(1, Math.round((4 + Math.min(4, Math.round(Math.log2(st.z.s + 1)))) * ff * ff)); for (const X of [N, G, S]) blur(X, GW, GH, passes);
  // the blurred counts are per cell; the blur's area (about (2 passes + 1)^2 cells) turns them into the roles around a cell, so k = 10
  // damps the areas with few roles
  const Ak = (2 * passes + 1) ** 2, sc = new Float32Array(n); for (let q = 0; q < n; q++) sc[q] = (N[q] - G[q]) / (S[q] + 10 / Ak); lastHeat = { GW, GH, sc };
  // growing cells: the colour field's own colour drawn once more on top (added on black, laid over on paper), so the area glows in
  // its hue; shrinking cells: the background laid over, so the area dims. Changes below 0.2 stay as they are.
  const dark = !!T.glow, hot = document.createElement('canvas'), cold = document.createElement('canvas'); hot.width = cold.width = GW; hot.height = cold.height = GH;
  const hg = hot.getContext('2d'), cg = cold.getContext('2d'), hi = hg.createImageData(GW, GH), ci = cg.createImageData(GW, GH), b = rgbOf(bg);
  const base = lastField && lastField.GW === GW && lastField.GH === GH ? lastField.small.getContext('2d').getImageData(0, 0, GW, GH).data : null;
  for (let q = 0; q < n; q++) { const m = Math.abs(sc[q]); if (m < 0.2) continue; const k = Math.min(1, (m - 0.2) / 0.5);
    if (sc[q] > 0) { if (!base) continue; for (let c = 0; c < 3; c++) hi.data[q * 4 + c] = base[q * 4 + c]; hi.data[q * 4 + 3] = Math.round(base[q * 4 + 3] * k * (dark ? 1 : 0.8)); }
    else { for (let c = 0; c < 3; c++) ci.data[q * 4 + c] = +b[c]; ci.data[q * 4 + 3] = Math.round(255 * 0.7 * k); } }
  hg.putImageData(hi, 0, 0); cg.putImageData(ci, 0, 0); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.globalAlpha = 1;
  ctx.drawImage(cold, 0, 0, W, H); ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'; ctx.drawImage(hot, 0, 0, W, H); ctx.globalCompositeOperation = 'source-over'; }
// the mean hot-and-cold score (last drawn) over the roles of region c on the board at the scrubbed time
function heatMeanOf(c) { if (!lastHeat || !TL) return null; const f = tlFilt(), tm = scrub.tm, { GW, GH, sc } = lastHeat; let s = 0, n = 0;
  for (let r = 0; r < TLN; r++) { if (TLC[r] !== c || TLF[r] > tm || TLL[r] < tm || TLX[r] === 0xFFFF || !tlOk(r, f)) continue;
    const X0 = sx(TLX[r] / 65535) / W, Y0 = sy(TLY[r] / 65535) / H; if (X0 < 0 || X0 >= 1 || Y0 < 0 || Y0 >= 1) continue; s += sc[Math.floor(Y0 * GH) * GW + Math.floor(X0 * GW)]; n++; }
  return n ? s / n : null; }
// ---- interaction: drag the lens, drag elsewhere to move the map, tap to put the lens there; zoom with buttons or wheel
let drag = null; const touches = new Map(); let pinch = null;
const ptr = (e) => { const b = cv.getBoundingClientRect(); return [(e.clientX - b.left) / b.width * W, (e.clientY - b.top) / b.height * H]; };
// the grid of the drawn points (rebuilt in draw): cells of 24 px; hitAt gives the nearest point within 10 px of a screen position, or -1
function buildHit(Ly) { const cs = 24, nx = Math.ceil(W / cs) + 1, ny = Math.ceil(H / cs) + 1, cells = Array.from({ length: nx * ny }, () => []), X = new Float32Array(Ly.n), Y = new Float32Array(Ly.n);
  // places are not drawn on the geography: not pickable either; a company spread off its point (a stack) is picked where it is drawn
  Ly.ents.forEach((e, k) => { if (!vis[k] || (e.hidden && !st.all) || e.place || e.noHit) return; const x = sx(e.x) + (e.ox || 0), y = sy(e.y) + (e.oy || 0); if (x < -5 || y < -5 || x > W + 5 || y > H + 5) return; X[k] = x; Y[k] = y;
    cells[Math.max(0, Math.min(ny - 1, Math.floor(y / cs))) * nx + Math.max(0, Math.min(nx - 1, Math.floor(x / cs)))].push(k); });
  hitG = { cs, nx, ny, cells, X, Y, ly: Ly }; }
function hitAt(px, py) { const h = hitG; if (!h || h.ly !== lay()) return -1;   // the grid of another layer (the geography swapped its scope since the last frame): no hit
  let best = -1, bd = 100; const cx = Math.floor(px / h.cs), cy = Math.floor(py / h.cs);
  for (let y = Math.max(0, cy - 1); y <= Math.min(h.ny - 1, cy + 1); y++) for (let x = Math.max(0, cx - 1); x <= Math.min(h.nx - 1, cx + 1); x++) for (const k of h.cells[y * h.nx + x]) { const d = (h.X[k] - px) ** 2 + (h.Y[k] - py) ** 2; if (d < bd) { bd = d; best = k; } }
  return best; }
// the hover card of a company on the geography (name, place, open roles, field), or of a group of overlapping companies (count, roles, the biggest names; a click zooms in)
const hcard = document.createElement('div'); hcard.className = 'atlas-pop atlas-hover'; hcard.hidden = true; hcard.style.pointerEvents = 'none'; stage.appendChild(hcard);
function hoverCard(k, px, py) {
  if (st.mode !== 'geo' || k < 0) { hcard.hidden = true; return; }
  const Ly = lay(), e = Ly.ents[k]; if (!e || e.place) { hcard.hidden = true; return; }
  const G = e.grp; let html;
  if (G) html = `<div class="t">${esc(G.name || pick('Overlapping companies', 'Überlappende Firmen'))}</div><div class="m">${G.ks.length} ${pick('companies', 'Firmen')} · ${(G.tot || 0).toLocaleString()} ${pick('open roles', 'offene Stellen')}</div><div class="m">${esc([...new Set(G.ks.map((q) => shortName(coBy.has(Ly.ents[q].slug) ? coBy.get(Ly.ents[q].slug).name : Ly.ents[q].name)))].slice(0, 4).join(' · '))}${new Set(G.ks.map((q) => Ly.ents[q].slug)).size > 4 ? ' …' : ''}</div><div class="m">${pick('Click to zoom in', 'Klicken zum Hineinzoomen')}</div>`;
  else { const co = coRows[e.slug] || [], n = visibleRoles(e).length, cti = CT ? coInfo(e.slug, 'type') : null, ff1 = ix.fields.map((f, q) => [f, e.f ? e.f[q] : 0]).filter((x) => x[1] >= 0.25).sort((a, b) => b[1] - a[1])[0], fld = ff1 ? fieldLabel(ff1[0]) : '';
    html = `<div class="t">${esc(shortName(e.name))}</div>${co[6] ? `<div class="m">${esc(co[6])}</div>` : ''}<div class="m">${n} ${n === 1 ? pick('open role', 'offene Stelle') : pick('open roles', 'offene Stellen')}</div>${fld ? `<div class="m">${esc(fld)}</div>` : ''}`; }
  hcard.innerHTML = html; hcard.hidden = false;
  const sr = stage.getBoundingClientRect(), cr = cv.getBoundingClientRect(), f = cr.width / W, ox = cr.left - sr.left - stage.clientLeft, oy = cr.top - sr.top - stage.clientTop, x = ox + px * f, y = oy + py * f, pw = hcard.offsetWidth, ph = hcard.offsetHeight, sw = stage.clientWidth, sh = stage.clientHeight;
  let l = x + 14; if (l + pw > sw - 6) l = x - 14 - pw; l = Math.max(6, Math.min(l, sw - pw - 6)); hcard.style.left = l + 'px'; hcard.style.top = Math.max(6, Math.min(y - ph / 2, sh - ph - 6)) + 'px'; }
cv.addEventListener('pointerleave', () => { hcard.hidden = true; });
// hover: a point within 10 px shows its title (the canvas tooltip) and a hand; inside the lens a move cursor, elsewhere a grab
function hover(e) { const [px, py] = ptr(e), k = hitAt(px, py), _hc = hoverCard(k, px, py), t = k >= 0 ? (st.mode === 'roles' ? (lay().ents[k].past ? '' : cleanTitle(rows[lay().ents[k].idx[0]][1])) : lay().ents[k].name) : '';
  cv.style.cursor = k >= 0 ? 'pointer' : lensOn() && Math.hypot(px - sx(st.lens.x), py - sy(st.lens.y)) <= st.size * BW + 8 ? 'move' : 'grab'; const G = k >= 0 && st.mode === 'geo' ? lay().ents[k].grp : null; const t2 = G ? `${G.name || pick('This place', 'Dieser Ort')} · ${G.tot.toLocaleString()} ${pick('open roles', 'offene Stellen')} · ${G.ks.length} ${pick('companies', 'Firmen')}: ${G.ks.slice(0, 3).map((q) => shortName(lay().ents[q].name)).join(', ')}${G.ks.length > 3 ? ' …' : ''} (${pick('click to zoom in', 'klicken zum Hineinzoomen')})` : t; if (cv.title !== t2) cv.title = t2; }
// the card of the selected point (on the stage, so it also works in full screen): a role with its title as a link, company, region,
// level, age and the marks; or a company with its name, about text and open roles
const pop = document.createElement('div'); pop.className = 'atlas-pop'; pop.hidden = true; stage.appendChild(pop);
let popAt = 0; pop.addEventListener('click', (e) => { if (performance.now() - popAt < 450) { e.preventDefault(); e.stopPropagation(); } }, true);   // touch: the card opens under the finger and the click that follows the tap lands on it; that click is ignored
const banner = document.createElement('div'); banner.className = 'atlas-banner'; banner.hidden = true; stage.appendChild(banner);   // the link's banner (renderBanner)
const ageText = (i) => { const a = AGE[i]; return !isFinite(a) ? '' : a < 1 ? pick('new today', 'neu heute') : a < 7 ? pick('new this week', 'neu diese Woche') : a < 30 ? pick('new this month', 'neu diesen Monat') : pick(`${Math.round(a)} days ago`, `vor ${Math.round(a)} Tagen`); };
function popHtml(k) { const e = lay().ents[k], close = `<button type="button" class="atlas-pop-x" aria-label="${esc(pick('Close', 'Schließen'))}">×</button>`;
  if (e.past) return close + `<div class="t tl-t">…</div><div class="m tl-c"></div><div class="m">${esc(tlDates(e))}</div>`;
  if (e.place) { const cs = placeCos(k); return close + `<div class="t">${esc(e.name)}</div><div class="m">${e.n.toLocaleString()} ${e.n === 1 ? L('open role here', 'offene Stelle hier') : L('open roles here', 'offene Stellen hier')}</div>` + (cs.length ? `<div class="m" style="margin-top:4px;">${esc(cs.slice(0, 8).map((c) => shortName(c.name)).join(' · '))}${cs.length > 8 ? ' …' : ''}</div>` : ''); }
  if (st.mode === 'roles') { const i = e.idx[0], r = rows[i], reg = ix.regions[ix.attrs[i][3]] || '', age = ageText(i);
    return close + `<a class="t link" href="${roleLink(e.id, r[3])}">${esc(r[1])}</a><div class="m">${coHtml(r[2])}${reg ? ' · ' + esc(reg) : ''}${ix.attrs[i][1] ? ' · ' + esc(levelName(ix.attrs[i][1])) : ''}</div>${age ? `<div class="m">${esc(age)}</div>` : ''}<button type="button" class="atlas-pop-go">${L('Show the company', 'Firma zeigen')}</button>${voteHtml(e.id)}`; }
  const co = coRows[e.slug] || [e.about || ''];
  const desc = (isDe() && co[1]) ? co[1] : (co[0] || co[2] || e.about || '');
  const cti = CT ? coInfo(e.slug, 'type') : null, cv = CT && CT.ids && CT.ids[e.slug];
  const archName = cti ? pick(cti.label.en, cti.label.de) + (cv && CSTAGE.get(cv[5]) && cv[5] !== 'unknown' ? ' · ' + pick(CSTAGE.get(cv[5]).label.en, CSTAGE.get(cv[5]).label.de) : '') : ((isDe() && co[4]) ? co[4] : (co[3] || ''));
  const archCol = cti ? cti.color : (co[5] || 'var(--accent-text)');
  const loc = co[6] || '';
  const carUrl = co[7] || '';
  const webUrl = co[8] || '';
  const vr = visibleRoles(e), lk = linkInfo(e);
  const link = companyLink(e.slug);
  return close
    + (link ? `<a class="t link" href="${link}">${coHtml(e.name)}</a>` : `<div class="t">${coHtml(e.name)}</div>`)
    + (srcOf(e) === 'lists' ? `<div class="m" style="margin-top:2px;">${L('field from programme lists', 'Fachgebiet aus Programmlisten')}</div>` : '')
    + (archName || loc ? `<div class="m" style="margin-top:2px;">${archName ? `<span style="color:${archCol};font-weight:600;">${esc(archName)}</span>` : ''}${loc ? (archName ? ' · ' : '') + esc(loc) : ''}</div>` : '')
    + `<div class="m">${lk ? `<span class="co-has-roles">${lk.n} ${L('of', 'von')} ${lk.N} ${L('roles in the selection', 'Stellen in der Auswahl')}</span>` : e.idx.length ? `<span class="co-has-roles">${vr.length} ${vr.length === 1 ? L('open role here', 'offene Stelle hier') : L('open roles here', 'offene Stellen hier')}</span>` : `<span class="co-no-roles">${L('No open roles found', 'Keine offenen Stellen gefunden')}</span>`}</div>`
    + (desc ? `<div class="m" style="margin-top:4px;">${esc(snip(desc, 150))}</div>` : '')
    + `<div class="links" style="margin-top:6px;display:flex;gap:12px;font-size:12.5px;">${link ? `<a class="link" href="${link}">${L('Company page →', 'Firmenseite →')}</a>` : ''}${carUrl ? `<a class="link" href="${esc(carUrl)}" target="_blank" rel="noopener">${L('Careers ↗', 'Karriere ↗')}</a>` : (webUrl ? `<a class="link" href="${esc(webUrl)}" target="_blank" rel="noopener">${L('Website ↗', 'Webseite ↗')}</a>` : '')}</div>`
    + `<button type="button" class="atlas-pop-go">${L('Show its roles', 'Ihre Stellen zeigen')}</button>` + voteHtml(e.id); }
function showPop(k) { const Ly = lay(), e = Ly.ents[k]; pop.innerHTML = popHtml(k); pop.dataset.id = e.id; pop.hidden = false; sel = { k, ly: Ly }; if (e.past) tlFill(pop, e); }
function hidePop() { sel = null; pop.hidden = true; }
// the card beside its point (to the right, or to the left when it does not fit), inside the stage
function placePop(X, Y) { const sr = stage.getBoundingClientRect(), cr = cv.getBoundingClientRect(), f = cr.width / W, ox = cr.left - sr.left - stage.clientLeft, oy = cr.top - sr.top - stage.clientTop;
  const x = ox + X * f, y = oy + Y * f, pw = pop.offsetWidth, ph = pop.offsetHeight, sw = stage.clientWidth, sh = stage.clientHeight;
  let l = x + 14; if (l + pw > sw - 6) l = x - 14 - pw; l = Math.max(6, Math.min(l, sw - pw - 6)); const t = Math.max(6, Math.min(y - ph / 2, sh - ph - 6));
  pop.style.left = l + 'px'; pop.style.top = t + 'px'; }
document.addEventListener('keydown', (e) => { if (e.key !== 'Escape') return; emit('escape', {}); if (sel) { hidePop(); draw(); } });
cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); stopAnim(); if (e.isPrimary) { touches.clear(); pinch = null; }   // the first contact of a gesture: no entry of an earlier one (a missed up or cancel) survives
  touches.set(e.pointerId, ptr(e));
  if (touches.size === 2) { const [a1, b1] = [...touches.values()]; pinch = { d: Math.hypot(a1[0] - b1[0], a1[1] - b1[1]), s: st.z.s, ax: ux((a1[0] + b1[0]) / 2), ay: uy((a1[1] + b1[1]) / 2) }; drag = null; return; }
  const [px, py] = ptr(e), dx = px - sx(st.lens.x), dy = py - sy(st.lens.y);
  drag = lensOn() && Math.hypot(dx, dy) <= st.size * BW + 8 ? { kind: 'lens', px, py, moved: 0 } : { kind: 'pan', px, py, cx: st.z.cx, cy: st.z.cy, moved: 0 }; });
cv.addEventListener('pointermove', (e) => { if (touches.has(e.pointerId) && e.pointerType === 'mouse' && e.buttons === 0) { touches.delete(e.pointerId); drag = null; if (touches.size < 2) pinch = null; }   // a mouse that reports no button is not down any more
  if (!touches.has(e.pointerId)) { if (e.pointerType === 'mouse' && !e.buttons) hover(e); return; } touches.set(e.pointerId, ptr(e));
  if (pinch && touches.size === 2) { const [a1, b1] = [...touches.values()], d = Math.hypot(a1[0] - b1[0], a1[1] - b1[1]); iactStart(false); { const s1 = Math.max(minZoom(), Math.min(maxZoom(), pinch.s * d / Math.max(pinch.d, 1))), mx = (a1[0] + b1[0]) / 2, my = (a1[1] + b1[1]) / 2; st.z.s = s1; if (s1 <= 1) { st.z.cx = 0.5; st.z.cy = 0.5; } else { st.z.cx = pinch.ax - (mx - W / 2) / (s1 * BW); st.z.cy = pinch.ay - (my - H / 2) / (s1 * BH); } draw(); } return; }   // two fingers: zoom and move, the point under the fingers' middle stays under it
  if (!drag) return; const [px, py] = ptr(e); drag.moved = Math.max(drag.moved, Math.hypot(px - drag.px, py - drag.py));
  if (drag.kind === 'lens') { st.lens.x = ux(px); st.lens.y = uy(py); } else { st.z.cx = drag.cx - (px - drag.px) / BW / st.z.s; st.z.cy = drag.cy - (py - drag.py) / BH / st.z.s; iactStart(false); }
  draw(); });
const endPtr = (e) => { iactStop(); touches.delete(e.pointerId); if (pinch) { if (touches.size < 2) { pinch = null; resample(); } return; }
  if (!drag) return; const [px, py] = ptr(e), tap = drag.moved < 5, k = tap && !hook.labelTap ? hitAt(px, py) : -1, kind = drag.kind; drag = null;
  if (k >= 0 && st.mode === 'geo' && lay().ents[k].grp) { const vd = geoUni() ? 360 * geoView().w : 360 / Math.max(1, st.z.s); zoomTo(st.z.s * Math.max(2, vd / 1.9), px, py); return; }   // a place point: zoom in until it splits
  const e0 = k >= 0 ? lay().ents[k] : null; if (k >= 0 && !e0) { draw(); return; }
  if (k >= 0) { const id = e0.id; if (hk.own && st.mode !== 'geo') { emit('tap', { id, mode: st.mode }); return; } if (e.pointerType === 'touch') popAt = performance.now(); showPop(k); draw(); emit('tap', { id, mode: st.mode }); return; }   // a tap on a point opens its card (or the module's focus; the geography's company dots always their card); the lens stays where it is
  if (tap) emit('tap', { id: null, mode: st.mode });
  if (tap) hidePop();
  if (hook.labelTap && tap) return;   // a tap on an area name or a pill: its action follows at once and changes the view itself, the map is not redrawn first (that took a full draw before the action ran)
  const moved = kind === 'lens' || (tap && lensOn()); if (kind === 'pan' && tap && lensOn()) { st.lens.x = ux(px); st.lens.y = uy(py); }
  if (moved) PF.bumpExplored(); resample(); if (moved) { computeTaste(); renderPersonas(); draw(); } };
cv.addEventListener('pointerup', endPtr); cv.addEventListener('pointercancel', endPtr);
// a press that starts on a DOM label or pill (area names, hubs, pins) behaves like a press on the canvas: the canvas gets the pointerdown and the pointer's capture, so a drag pans and a
// second finger pinches. A clean tap (under 6 px, under 600 ms) runs the element's own action (act) once the canvas has finished the gesture; a click that still reaches the element is ignored
let labelTapDown = null;
function handOff(e, act) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  labelTapDown = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), act };
  try { cv.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, clientX: e.clientX, clientY: e.clientY, button: e.button, buttons: e.buttons })); } catch (err) { labelTapDown = null; }
}
window.addEventListener('pointerup', (e) => { const d = labelTapDown; if (!d || e.pointerId !== d.id) return; labelTapDown = null;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6 && performance.now() - d.t < 600) { hook.labelTap = true; hook.tapAt = performance.now(); setTimeout(() => { hook.labelTap = false; d.act(); }, 0); } }, true);
window.addEventListener('pointercancel', (e) => { if (labelTapDown && e.pointerId === labelTapDown.id) labelTapDown = null; }, true);
function zoomTo(s1, px, py, then = true) { const x0 = ux(px), y0 = uy(py); st.z.s = Math.max(minZoom(), Math.min(maxZoom(), s1)); if (st.z.s <= 1) { st.z.cx = 0.5; st.z.cy = 0.5; } else { st.z.cx = x0 - (px - W / 2) / (st.z.s * BW); st.z.cy = y0 - (py - H / 2) / (st.z.s * BH); } if (then) resample(); else draw(); }
function zoom(f, px = W / 2, py = H / 2) { zoomTo(st.z.s * f, px, py); }
cv.addEventListener('mousedown', (e) => { if (e.detail > 1) e.preventDefault(); });      // a double click zooms; it should not select page text
cv.addEventListener('dblclick', (e) => { e.preventDefault(); const [px, py] = ptr(e); zoom(2, px, py); });
// wheel steps are gathered and applied once per frame, so a fast wheel or trackpad does not queue one full draw per step
let wheelF = 1, wheelAt = null, wheelRaf = 0;
// the factor follows the distance: a mouse notch (about 100 px, or 3 lines) is 1.25 x, a trackpad's many small steps add up to the same per distance;
// a pinch (ctrlKey) is stronger per pixel; a sideways swipe (no deltaY) does nothing
const wheelPx = (e) => e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 600 : 1);
cv.addEventListener('wheel', (e) => { e.preventDefault(); const d = wheelPx(e); if (!d) return; wheelAt = ptr(e);
  wheelF *= Math.exp(-Math.max(-300, Math.min(300, d)) * (e.ctrlKey ? 0.01 : 0.00223));
  if (!wheelRaf) wheelRaf = requestAnimationFrame(() => { wheelRaf = 0; const f = wheelF; wheelF = 1; const nw = performance.now(), keepOn = st.mode === 'geo' && nw - wheelPrev < 700; wheelPrev = nw; iactStart(true, keepOn ? 450 : 150); zoomTo(st.z.s * f, ...wheelAt, false); }); }, { passive: false });
const zAt = () => (lensOn() ? [sx(st.lens.x), sy(st.lens.y)] : [W / 2, H / 2]);   // the buttons zoom about the lens, or the middle without it
$('atlas-zin').addEventListener('click', () => viewChange(() => zoom(1.5, ...zAt())));
$('atlas-zout').addEventListener('click', () => viewChange(() => zoom(1 / 1.5, ...zAt())));
$('atlas-zreset').addEventListener('click', () => viewChange(() => { fitOrWhole(); resample(); }));
// the header of each view: its eyebrow, its own title and a one-line subtitle (the page shells carry the same words for the first paint)
const HEADERS = {
  roles: [['ATLAS · ROLES BY MEANING', 'ATLAS · STELLEN NACH BEDEUTUNG'], ['Role atlas', 'Stellen-Atlas'], ['Open roles by meaning: every role is a point, and similar work sits together.', 'Offene Stellen nach Bedeutung: jede Stelle ist ein Punkt, ähnliche Arbeit liegt beieinander.']],
  companies: [['ATLAS · COMPANIES BY DOMAIN & CAPABILITIES', 'ATLAS · FIRMEN NACH FACHGEBIET & KOMPETENZEN'], ['Company atlas', 'Firmen-Atlas'], ['Companies by domain and capabilities: every employer is a point, and companies with similar work sit together.', 'Firmen nach Fachgebiet und Kompetenzen: jeder Arbeitgeber ist ein Punkt, Firmen mit ähnlicher Arbeit liegen beieinander.']],
  geo: [['MAP · ROLES AND COMPANIES', 'KARTE · STELLEN UND FIRMEN'], ['Map of roles and companies', 'Karte der Stellen und Firmen'], ['Where the companies are and where roles are open, from the world down to districts.', 'Wo die Firmen sind und wo Stellen offen sind, von der Welt bis zu den Landkreisen.']],
};
function updateModeHeader() {
  const H3 = HEADERS[st.mode] || HEADERS.roles, sec = document.querySelector('.section.atlas');
  const eyebrow = sec && sec.querySelector('.atl-eyebrow, .eyebrow'), h = sec && sec.querySelector('.atl-h1, h1, h2');
  const sub = sec && sec.querySelector('.atl-about > summary > span:first-child'), intro = sec && sec.querySelector('.intro');
  const set = (el, pair) => { if (el) { el.textContent = pick(pair[0], pair[1]); el.dataset.de = pair[1]; } };
  set(eyebrow, H3[0]); set(h, H3[1]); set(sub, H3[2]); if (intro) set(intro, H3[2]);
  if (PAGES && PAGES[st.mode]) {   // the view's own page: its address, its title, and the page links marking it
    const url = new URL(PAGES[st.mode], location.href); url.hash = location.hash; if (url.href !== location.href) history.replaceState(null, '', url.href);
    if (TITLES && TITLES[st.mode]) document.title = TITLES[st.mode];
    document.querySelectorAll('a[href]').forEach((a) => { const m = Object.keys(PAGES).find((k) => PAGES[k] === a.getAttribute('href')); if (!m) return; if (m === st.mode) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  }
}
// the option buttons stand for the select or the checkbox behind them (those keep their events): a click sets it and fires its change
mount.addEventListener('click', (e) => { const b = e.target.closest('.atlas-pills button'); if (!b) return; e.stopImmediatePropagation();
  if (b.dataset.toggle) { const c = $(b.dataset.toggle); c.checked = !c.checked; c.dispatchEvent(new Event('change', { bubbles: true })); }
  else { const sel = $(b.parentNode.dataset.for); if (sel.value !== b.dataset.v) { sel.value = b.dataset.v; sel.dispatchEvent(new Event('change', { bubbles: true })); } }
  syncPills(); }, true);
// the option buttons of a select (made from its options) and their pressed state, kept in step with the select (it is also set by code)
function syncPills() { mount.querySelectorAll('.atlas-pills').forEach((g) => { const sel = g.dataset.for && $(g.dataset.for);
    if (sel) { if (g.childElementCount !== sel.options.length) g.innerHTML = [...sel.options].map((o) => `<button type="button" data-v="${esc(o.value)}">${o.innerHTML}</button>`).join('');
      g.querySelectorAll('button').forEach((x) => { const on = String(x.dataset.v === sel.value); if (x.getAttribute('aria-pressed') !== on) x.setAttribute('aria-pressed', on); }); }
    g.querySelectorAll('button[data-toggle]').forEach((x) => { const on = String(!!$(x.dataset.toggle).checked); if (x.getAttribute('aria-pressed') !== on) x.setAttribute('aria-pressed', on); }); }); }
mount.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'atlas-save-img') { saveImage().catch((err) => { $('atlas-status').textContent = err.message || String(err); }); }
  else if (b.id === 'atlas-fs') toggleFs();
  else if (b.closest('#atlas-mode')) goView(b.dataset.m);
  else if (b.closest('#atlas-fields')) viewChange(() => { const f = b.dataset.f; if (st.fields.has(f)) st.fields.delete(f); else st.fields.add(f); b.setAttribute('aria-pressed', String(st.fields.has(f))); fieldSum(); if (lnk) { linkBuild(lnk); fitLinked(); } else if (!perScope) fitTo(); resample(); });
  else if (b.id === 'atlas-shuffle') resample();
  else if (b.id === 'atlas-play') tlPlay();
  else if (b.closest('#atlas-morph')) geoPlay(+b.dataset.t);
  else if (b.closest('#atlas-gview')) geoSetView(b.dataset.v);
  else if (b.closest('#atlas-branches')) viewChange(() => { const k = b.dataset.b; if (st.branches.has(k)) st.branches.delete(k); else st.branches.add(k); b.setAttribute('aria-pressed', String(st.branches.has(k))); resample(); });
  else if (b.classList.contains('hd')) { const li = b.closest('li'), id = li.dataset.id, on = li.classList.toggle('open'); b.setAttribute('aria-expanded', String(on)); if (on) st.open.add(id); else st.open.delete(id); fillRole(li); }
  else if (b.classList.contains('atlas-pop-x')) { hidePop(); draw(); }
  else if (b.classList.contains('atlas-pop-go')) linkFromCard();
  else if (b.classList.contains('atlas-banner-x')) { lnk = null; resample(); }
  else if (b.closest('.atlas-vote')) {
    const host = b.closest('li, .atlas-pop'), id = host.dataset.id, v = +b.dataset.v; ratings = loadRatings(); const r = ratings[id] || {};
    if (r.vote === v) delete r.vote; else r.vote = v; if (Object.keys(r).length) ratings[id] = r; else delete ratings[id]; saveRatings(ratings); computeTaste(); renderPersonas();
    host.querySelector('.atlas-vote').outerHTML = voteHtml(id);   // the same mark in the lens list, if it is listed there
    $('atlas-list').querySelectorAll('li').forEach((x) => { if (x !== host && x.dataset.id === id) x.querySelector('.atlas-vote').outerHTML = voteHtml(id); }); draw();
  }
});
mount.addEventListener('click', async (e) => {
  const pe = e.target.closest('[data-persona]');
  if (pe) { const id = pe.dataset.persona; let c = PF.chosenPersonas(); c = c.includes(id) ? c.filter((x) => x !== id) : [...c, id].slice(-2); PF.choosePersonas(c); renderPersonas(); computeTaste(); draw(); return; }
  if (e.target.closest('#atlas-forget')) { PF.forgetAll(); ratings = {}; prefVals = {}; cvEmb = null; renderPersonas(); renderPrefs(); renderCv(); computeTaste(); resample(); return; }
  if (e.target.closest('#atlas-save')) { PF.saveProfileFile($('atlas-save-cv').checked); return; }
  const pb = e.target.closest('.pref5 button');
  if (pb) { const id = pb.closest('[data-p]').dataset.p, v = +pb.dataset.v; prefVals[id] = prefVals[id] === v ? 0 : v; setJ(K.prefs, prefVals); renderPrefs(); computeTaste(); draw(); return; }
  if (e.target.closest('#atlas-cv-forget')) { cvEmb = null; try { localStorage.removeItem(K.cv); } catch (x) { /* nothing kept */ } renderCv(); computeTaste(); draw(); return; }
  if (e.target.closest('#atlas-cv-read')) {
    const text = $('atlas-cv-text').value.trim(), stat = $('atlas-cv-status'); if (text.length < 20) { stat.innerHTML = L('Paste a few lines first.', 'Bitte zuerst ein paar Zeilen einfügen.'); return; }
    const btn = e.target.closest('#atlas-cv-read'); btn.disabled = true;
    try {
      const { loadModel } = await import('./embed.js');
      const m = await loadModel({ modelUrl: cfg.model_url, cacheName: modelCache(), onProgress: (f) => { stat.textContent = (f < 0.97 ? (isDe() ? 'Lade Modell: ' : 'Loading the model: ') + Math.round(f * 100) + ' %' : (isDe() ? 'Starte …' : 'Starting…')); } });
      stat.textContent = isDe() ? 'Lese …' : 'Reading…'; const v = await m.embed(text, 512);
      cvEmb = { v: Array.from(v, (x) => Math.round(x * 1e4) / 1e4), on: true }; setJ(K.cv, cvEmb); renderCv(); computeTaste(); draw();
    } catch (err) { stat.textContent = (isDe() ? 'Das Modell lässt sich hier nicht starten: ' : 'The model could not start here: ') + (err.message || err); btn.disabled = false; }
  }
});
mount.addEventListener('change', async (e) => {
  if (e.target.id === 'atlas-cv-file' && e.target.files.length) { const stat = $('atlas-cv-status');
    try { const { fileText } = await import('./pdftext.js'); $('atlas-cv-text').value = await fileText(e.target.files[0]); stat.textContent = isDe() ? 'Gelesen; jetzt mit dem Modell lesen.' : 'Read; now read it with the model.'; }
    catch (err) { stat.textContent = err.message || String(err); } return; }
  if (e.target.id === 'atlas-load' && e.target.files.length) { try { await PF.loadProfileFile(e.target.files[0]); ratings = loadRatings(); prefVals = getJ(K.prefs, {}); cvEmb = getJ(K.cv, null); renderPersonas(); renderPrefs(); renderCv(); computeTaste(); resample(); $('atlas-status').insertAdjacentHTML('afterbegin', L('Profile loaded. ', 'Profil geladen. ')); } catch (err) { $('atlas-status').textContent = err.message || String(err); } return; }
  if (e.target.id === 'atlas-linked') { if (!e.target.checked) { lnk = null; resample(); } return; }   // on: the next switch of view carries the selection
  if (e.target.id === 'atlas-all') { st.all = e.target.checked; draw(); return; }
  if (e.target.id === 'atlas-cv-on') { cvEmb.on = e.target.checked; setJ(K.cv, cvEmb); computeTaste(); draw(); }
  if (e.target.id === 'atlas-taste' || e.target.id === 'atlas-heat') draw();
});
$('atlas-scope').addEventListener('change', (e) => { if (st.mode === 'geo' && geoUni()) { st.scope = +e.target.value; const sc = cfg.scopes[st.scope]; if (sc && GEO.scopes[sc.id]) { geoFetchScope(sc.id); geoFly(geoBoxZ(sc.id), () => resample()); } return; }
  viewChange(() => { st.scope = +e.target.value; const before = layers.roles; layers.roles = roleMapFor(st.scope); if (lnk) linkBuild(lnk);
  if (perScope) { if (layers.roles !== before && st.mode === 'roles') { st.sample = []; st.z = { s: 1, cx: 0.5, cy: 0.5 }; } }
  else if (lnk) fitLinked(); else fitTo();
  resample(); }); });
const lensHead = () => { $('atlas-in').textContent = lensOn() ? pick('In the lens', 'In der Lupe') : pick('In view', 'Im Blick'); };
$('atlas-size').addEventListener('change', (e) => { st.size = +e.target.value; lensHead(); resample(); });
$('atlas-colorby').value = COLORBY.v;
$('atlas-colorby').addEventListener('change', (e) => { COLORBY.v = e.target.value === 'field' ? 'field' : 'family'; try { const u = new URL(location.href); if (COLORBY.v === 'field') u.searchParams.set('colorby', 'field'); else u.searchParams.delete('colorby'); history.replaceState(null, '', u.href); } catch (x) { /* the address stays */ } fxCache.key = ''; syncPills(); draw(); window.dispatchEvent(new CustomEvent('atlas-colorby', { detail: COLORBY.v })); });
$('atlas-look').value = VIEWM.mode;
$('atlas-look').addEventListener('change', (e) => { VIEWM.mode = e.target.value === 'clusters' ? 'clusters' : 'dots'; try { localStorage.setItem(storageKey('atlas-look'), VIEWM.mode); } catch (x) { /* this visit only */ } syncPills(); draw(); });
$('atlas-cocol').addEventListener('change', () => { geo.colTouched = true; draw(); });   // the geography's company colours: type, domain or hiring
if (cfg.geomap) { const sl = $('atlas-morph-t'); sl.addEventListener('input', (e) => { geoStop(); geoSetT(+e.target.value); }); sl.addEventListener('pointerdown', () => geoStop()); }
if (TL) { $('atlas-time').addEventListener('input', (e) => { tlStop(); setScrub(+e.target.value); }); ['pointerdown', 'keydown'].forEach((ev) => $('atlas-time').addEventListener(ev, () => tlStop())); }
window.addEventListener('storage', () => { ratings = loadRatings(); prefVals = getJ(K.prefs, {}); cvEmb = getJ(K.cv, null); renderPersonas(); renderPrefs(); renderCv(); computeTaste(); draw(); });
fitOrWhole();
resample();
// for scripts (scripts/export_atlas.mjs): the image export and the view switch
if (PAGES) {   // the views have pages: the page links switch the view (in place, so a link between the views survives), the view buttons are not needed
  const mb = $('atlas-mode'); if (mb) mb.style.display = 'none';
  document.addEventListener('click', (ev) => { const a = ev.target.closest && ev.target.closest('a[href]'); if (!a || ev.defaultPrevented || ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const m = Object.keys(PAGES).find((k) => PAGES[k] === a.getAttribute('href')); if (!m) return; ev.preventDefault(); if (m !== st.mode) goView(m); });
}
if (['companies', 'geo'].includes(mount.dataset.mode) && mount.dataset.mode !== st.mode) setView({ mode: mount.dataset.mode });   // this page's view
else updateModeHeader();
// the first paint is done: now the vectors (role and company), then the views that use them are drawn again
// ---- the hook for a site module (config atlas_links.module, imported after the first paint next to this file, with its version): events
// 'draw' (after every frame, also the frames of a change of view), 'tap' (a point, or id null for the empty map), 'escape', 'data' (late files in);
// setFilter(fn of a role's board index | null) narrows the roles like a field filter; setMask(Set of entity ids | null) lights those and dims the rest
// (as a link does); setLabels(true) leaves the area names to the module; own(true) gives the taps to the module (no card)
globalThis.__atlasFit = () => { const Ly = lay(); let a = 1e9, b = 1e9, c = -1e9, d = -1e9, n = 0; Ly.ents.forEach((e, k) => { if (e.place || !vis[k]) return; const x = sx(e.x), y = sy(e.y); n++; a = Math.min(a, x); c = Math.max(c, x); b = Math.min(b, y); d = Math.max(d, y); }); return { n, l: +(a / W).toFixed(3), r: +(1 - c / W).toFixed(3), t: +(b / H).toFixed(3), b: +(1 - d / H).toFixed(3), z: +st.z.s.toFixed(2) }; };   // the margins of the fitted points as shares of the canvas (page check)
globalThis.__atlasDom = () => { const Ly = lay(), ents = Ly.ents.filter((e) => !e.place && e.slug), miss = ents.filter((e) => !domOf(e)); const hiring = Ly.ents.map((e, k) => [e, k]).filter(([e, k]) => !e.place && e.slug && (coN && coN[k] > 0)), hMiss = hiring.filter(([e]) => !domOf(e)); return { hiring: hiring.length, hiringWithDomain: hiring.length - hMiss.length, hiringMiss: hMiss.slice(0, 6).map(([e]) => e.slug), ctLoaded: !!CT, ctN: CT && CT.ids ? Object.keys(CT.ids).length : 0, kind: Ly.kind, n: ents.length, withDomain: ents.length - miss.length, missSample: miss.slice(0, 8).map((e) => e.slug + '|' + (CT && CT.ids && CT.ids[e.slug] ? JSON.stringify(CT.ids[e.slug]) : 'noCT')) }; };   // a check of the domain lookup (used by the page checks)
const hook = { areaBoxes: null, handOff: (e, act) => handOff(e, act), tapAt: 0, labelTap: false, on: (t, fn) => hookEv.addEventListener(t, (e) => fn(e.detail)), cfg, ix, rows, at, LAY, mount, stage, canvas: cv, dataUrl, roleLink, companyLink, L, esc, pick, isDe, cleanCo, coHtml, rf: () => Promise.resolve(loadRF()).then(() => RF),   // each role's own function labels (role-functions.json, one fetch)
 
  ready: () => rowsReady, st: () => ({ mode: st.mode, scope: st.scope, fields: [...st.fields], z: { ...st.z }, fitS: st.fitS, W, H, BW, BH }), layer: () => lay(), vis: () => vis, coN: () => coN,
  toScreen: (x, y) => [sx(x), sy(y)], toMap: (px, py) => [ux(px), uy(py)], visibleRoles: (e) => visibleRoles(e), coRow: (slug) => coRows[slug] || null, coLogo,
  setFilter: (fn) => { hk.filter = fn || null; if (lnk) linkBuild(lnk); }, setMask: (ids) => { hk.mask = ids || null; }, setLabels: (on) => { hk.ownLabels = !!on; }, own: (on) => { hk.own = !!on; },
  colorBy: () => COLORBY.v, domOf: (e) => domOf(e), setFocusFam: (q) => { if (q !== focusFam) { focusFam = q; draw(); } }, redraw: () => resample(), paint: () => draw(), fit: () => { fitOrWhole(); }, setZoom: (z, anim = true) => { const f = () => { st.z = { s: Math.max(1, Math.min(maxZoom(), z.s)), cx: z.cx, cy: z.cy }; resample(); }; if (anim) viewChange(f); else f(); },
  change: (fn) => viewChange(() => { fn(); resample(); }), setScope: (k) => { st.scope = k; $('atlas-scope').value = String(k); layers.roles = roleMapFor(k); if (lnk) linkBuild(lnk); },
  card: (id) => { const Ly = lay(), k = Ly.ents.findIndex((e) => e.id === id); if (k < 0) { hidePop(); return; } showPop(k); draw(); }, closeCard: () => { hidePop(); draw(); } };
if (cfg.atlas_links && cfg.atlas_links.module) {   // the module's address: next to this file, with this file's version and the data's build
  const u = new URL(cfg.atlas_links.module, import.meta.url); u.search = new URL(import.meta.url).search; if (cfg.atlas_links.v) u.searchParams.set('b', cfg.atlas_links.v);
  import(u.href).then((m) => (m && m.default ? m.default(hook) : null)).catch((e) => { console.warn('[atlas] module not loaded', e); hk.ownLabels = false; draw(); }); }
// first the titles, neighbours, tags and company files (the cards and labels), then the vectors; a view, a link or a selection set
// meanwhile (a deep link) stays: the layers are refreshed in place, nothing is refitted
(async () => {
  if (st.mode === 'geo' || mount.dataset.mode === 'geo') { await geoLoad(); if (PA.loading) await PA.loading; }   // geography: its map and place files first; titles and vectors after
  coIdxLoad();
  await Promise.all([loadRows(), loadGraph(), loadRF(), ROLE_PAGE ? loadCoRows() : null, ROLE_PAGE ? loadCT() : null, coIdxP]);
  personaVecs = PF.personaVectors(ix, rows); emit('data', { rows: true }); renderList(); draw();
  try {
    const [vb, cv] = await fetchVectors();
    CVEC = cv; fillVectors(vb); vecHooks.splice(0).forEach((f) => f()); personaVecs = PF.personaVectors(ix, rows);
    if (worldMap) { const before = layers.roles; worldMap = null; roleMaps.clear(); layers.roles = roleMapFor(st.scope); if (sel && sel.ly === before) sel.ly = layers.roles; }
    computeTaste(); emit('data', { vectors: true }); resample();
  } catch (e) { console.warn('[atlas] vectors not loaded', e); }
})();
const CAM = new URLSearchParams(location.search).has('cam');
if (CAM) window.jobcrawlPlace = { camera: ({ lon, lat, deg }) => { cancelAnimationFrame(geo.fly); const F = geoFrame(), r = lat * Math.PI / 180, wx = (lon + 180) / 360, wy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
    st.z = { s: 360 * W / (F.p * deg), cx: 0.5 + (wx - F.mx) * F.p / BW, cy: 0.5 + (wy - F.my) * F.p / BH }; draw(); setTimeout(() => { if (st.mode === 'geo') resample(); }, 0); return geoDeg(); },
  ready: () => PA.ready, detail: () => PA.detail, info: () => { if (!PA.ready) return null; const G = PA.M.GEO, D = PA.D, u = (lv, id) => { const x = PA.n.get(lv + ':' + id); return x ? x.n : null; };
    return { sel: D.nSel, cnt: { ...D.cnt }, coOnlyDE: D.coOnly.DE || 0, inView: paInView(), deg: geoDeg(), zoom: paZoom(geoDeg()), tier: paTier(geoDeg()), detail: PA.detail, missing: D.missing, surface: PA.pv.surface, built: PA.pv.built,
      compare: PA.pv.compare || null, bavaria: u('state', 'DE2'), oberbayern: null, munich: u('county', 'DE212'), munichLand: u('county', 'DE21H'), germany: u('country', 'DE'), singapore: u('country', 'SG'), sgCountryOnly: D.coOnly.SG || 0, clusters: PA.circles.length, labels: PA.lastLabels || [],
      deCountiesInScope: [...geo.lays.values()].flatMap((Lg) => Lg.counties.map((c) => c.id).concat(Lg.shapes.filter((s) => s.kind === 'district').map((s) => s.id))), deCountiesMissing: [...geo.lays.values()].flatMap((Lg) => Lg.counties.map((c) => c.id).concat(Lg.shapes.filter((s) => s.kind === 'district').map((s) => s.id))).filter((id) => PA.detail && !PA.n.has('county:' + id)) }; } };
mount.addEventListener('change', (e) => { if (e.target && e.target.id === 'atlas-shade') { GEO_SHADE.on = !!e.target.checked; try { localStorage.setItem(storageKey('atlas-geo-shade'), GEO_SHADE.on ? '1' : '0'); } catch (er) {} draw(); } });
window.jobcrawlAtlas = { renderImage, setView, zoomRel: (f, cx, cy) => hook.setZoom({ s: (st.fitS || 1) * f, cx: cx ?? st.z.cx, cy: cy ?? st.z.cy }, false), zoomInfo: () => ({ s: st.z.s, fitS: st.fitS, cx: st.z.cx, cy: st.z.cy }), ready: () => ({ rows: rowsReady, vectors: vecReady, place: PA.ready, geo: !!GEO }), 
  ne: () => (PA.ready ? { loaded: [...(PA.M.GEO.neLoaded || [])], drawn: [...PA.ne], log: PA.neLog, stats: PA.D.neStats || null, regions: (PA.M.GEO.regions || []).length, gen: PA.neGen } : null), pills: () => (PILLS.mod ? PILLS.mod.state() : null), pillsApi: () => PILLS.mod, geo: { t: () => geo.t, set: (t) => { geoStop(); geoSetT(t); }, play: (to) => geoPlay(to), loaded: () => !!GEO }, link: () => (lnk ? { from: lnk.from, to: lnk.to, n: lnk.n, lit: lnk.lit, maxShare: lnk.maxShare, sim: !!lnk.sim, picked: !!lnk.picked, empty: lnk.empty, top: lnk.top } : null), lastRender: () => lastRender, view: () => ({ W, H, BW, BH, z: { ...st.z } }),
  lens: () => ({ x: st.lens.x, y: st.lens.y, size: st.size }), inLens: () => inLens(), pointAt: (k) => { const e = lay().ents[k]; return e ? [sx(e.x), sy(e.y)] : null; },
  timeline: () => (TL ? { steps: TL.steps.length, kind: TL.kind, idx: scrub.idx, tm: scrub.tm, end: TL.end, records: TLN } : null), scrubTo: (i) => { tlStop(); setScrub(i); }, play: () => tlPlay(), heatMean: (c) => heatMeanOf(c), heatOn: (on) => { $('atlas-heat').checked = !!on; draw(); }, layer: () => { const Ly = lay(); return { n: Ly.ents.length, embers: Ly.ents.filter((e) => e.ember).length }; }, heatCells: () => { if (!lastHeat) return null; let mx = 0, big = 0, pos = 0, neg = 0; for (const v of lastHeat.sc) { const m = Math.abs(v); if (m > mx) mx = m; if (m >= 0.05) { big++; if (v > 0) pos++; else neg++; } } return { cells: lastHeat.sc.length, max: +mx.toFixed(3), warm: pos, cool: neg }; } };
