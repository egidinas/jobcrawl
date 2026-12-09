// Escalating per-host hold after HTTP 429/503, for a host that gives no Retry-After.
// Adapted from strelov1/freehire (MIT, Copyright (c) 2026 freehire contributors), internal/ingest/sources/hostbackoff.go.
//
// policy.mjs already holds every request to a host that has just refused one (one shared cooldown per host, Retry-After honoured). What it did
// not do is escalate: a host that keeps refusing without a Retry-After got the same flat 30 s (429) or 10 s (503) every time. This keeps a streak
// per host: a refusal that arrives AFTER the previous hold has run out doubles the next default hold, up to MAX_FACTOR times the base; the refusals
// of one burst (requests already in flight when the first 429 came) count once; a served response resets the streak (it never shortens a hold that
// is already set). A Retry-After from the server always wins when it is longer than the escalated hold.
export const MAX_FACTOR = 4;   // 30 s -> 60 -> 120 s for a 429; 10 s -> 20 -> 40 s for a 503

export class HostBackoff {
  constructor({ now = Date.now } = {}) { this.now = now; this.until = new Map(); this.streak = new Map(); }

  /** Seconds to hold `host` after a refusal. `baseSec` = the default hold, `hintSec` = Retry-After in seconds or null. */
  refused(host, baseSec, hintSec = null) {
    const t = this.now();
    const held = (this.until.get(host) ?? 0) > t;
    let secs;
    if (held) {
      // one burst: no escalation, but the server's Retry-After or a longer status default (30 s for 429 after a 503's 10 s) still extends the hold
      secs = hintSec ?? baseSec;
    } else {
      const n = this.streak.get(host) ?? 0;
      const factor = Math.min(2 ** n, MAX_FACTOR);
      this.streak.set(host, n + 1);
      secs = hintSec != null ? hintSec : baseSec * factor;   // the server's own figure wins, as before
    }
    if (secs > 0) this.until.set(host, Math.max(this.until.get(host) ?? 0, t + secs * 1000));
    return secs;
  }

  /** A response that was not refused: the escalation starts over (a hold already set stays). */
  served(host) { this.streak.delete(host); }

  /** Forget a host whose hold has expired and has no streak (the map must not keep every host ever met). */
  sweep() { const t = this.now(); for (const [h, u] of this.until) if (u <= t && !this.streak.has(h)) this.until.delete(h); }
}
