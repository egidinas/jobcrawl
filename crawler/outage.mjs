// Announced vendor outages (crawler/outages.json): while one lasts, and for some days after the vendor is back, nothing of that vendor is
// closed, swept to 'unknown' or counted as gone. A failed fetch never closes a role by itself; this covers what does: the 14-day sweep, the
// miss count, and a vendor that comes back with empty or half-filled lists.
//   [{ "provider": "icims", "hosts": ["icims.com"], "since": "2026-12-17", "until": "2026-12-29", "grace_days": 7, "why": "..." }]
// "until" is the earliest expected end. The hold runs to the later of "until" and the last day the vendor was seen down, plus the grace days.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DAY = 864e5;
const LIST = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../crawler/outages.json');
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };

export function makeOutages({ file = LIST, dataDir, now = () => new Date(), dryRun = false, log = console.log } = {}) {
  let list = [], seen = {};
  try { if (existsSync(file)) list = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { log(`[outage] ${file} not readable, no hold: ${e.message}`); }
  const stateFile = dataDir ? resolve(dataDir, 'outage-state.json') : null;      // provider -> last day it was seen down
  try { if (stateFile && existsSync(stateFile)) seen = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { seen = {}; }
  const endOf = (o) => Math.max(Date.parse(`${o.until}T23:59:59Z`), seen[o.provider] ? Date.parse(`${seen[o.provider]}T23:59:59Z`) : 0) + (o.grace_days ?? 7) * DAY;
  const active = () => list.filter((o) => now().getTime() >= Date.parse(`${o.since}T00:00:00Z`) && now().getTime() <= endOf(o));
  let held = 0;
  return {
    /** true: this posting must not be closed, swept or counted as gone today */
    holds(url) {
      const h = hostOf(url);
      const hit = Boolean(h) && active().some((o) => o.hosts.some((x) => h === x || h.endsWith(`.${x}`)));
      if (hit) held++;
      return hit;
    },
    /** the vendor did not answer in this cycle */
    down(provider) { if (list.some((o) => o.provider === provider)) seen[provider] = now().toISOString().slice(0, 10); },
    active,
    until: (provider) => { const o = list.find((x) => x.provider === provider); return o ? new Date(endOf(o)).toISOString().slice(0, 10) : null; },
    finish() {
      if (stateFile && !dryRun) { writeFileSync(`${stateFile}.tmp`, JSON.stringify(seen, null, 1) + '\n'); renameSync(`${stateFile}.tmp`, stateFile); }
      return active().map((o) => `OUTAGE ${o.provider}: nothing is closed until ${new Date(endOf(o)).toISOString().slice(0, 10)} (${o.why}; ${held} closings held back)`);
    },
  };
}
