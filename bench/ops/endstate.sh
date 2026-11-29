#!/bin/bash
# End state of the strangler-fig cut-over (owner 2026-11-29: "we want the new system to be the only system asap"). Staged, gated on green
# cycles, auto-rollback like rolling-flip.sh. Meant for a timer every 10 min (jcx-endstate.timer, armed by the coordinator); one run
# does at most one thing. Needs the jobcrawl code with routing.json "wide_new" (authority.mjs, upstream main) LIVE in the crawl tree.
#
# Stages (TARGET = the last stage this run may reach; default A, so every stage is armed on purpose):
#   A  providers -> new for every provider whose ledger boards are ALL eligible (MIN_BOARDS+ boards; pins kept); wide_new "eligible",
#      ledger = the live ledger. A board of such a provider that loses eligibility falls back to the legacy rule per board.
#   B  default -> new and every provider still "shadow" -> new (a provider route beats the default: "shadow" would keep its boards
#      out); providers or boards pinned "legacy" stay. Boards without eligibility or a shadow state fall back per board (counted).
#   C  wide_new "baseline": every board with a shadow state is authoritative; eligibility (parity against the legacy lifecycle output)
#      no longer gates it. This is the furthest the live code can go: the new path has no parser or writer of its own (it vetoes the
#      legacy close rule on the legacy answer), so there is no legacy parser to stop. What stays legacy is printed (see the runbook).
#      C drops the evidence gate (boards failing parity become authoritative) and saves nothing: a substitute, not before 3 Dec
#      (ENDSTATE_RUNBOOK.md, Cautions). It needs ALLOW_C=1 besides TARGET=C.
# Gates: after a step, GREEN_NEEDED (2) cycles that STARTED after it must be green under authority-check.mjs (wide-aware) before the next
# step; a red cycle restores routing.before.<stage>.json, writes ENDSTATE_ROLLED_BACK.flag and stops. Preconditions for any step:
# rolling-flip paused ($J/rolling/PAUSE: both scripts write routing.json), no ROLLED_BACK.flag / ENDSTATE_ROLLED_BACK.flag, no kill
# switch, wide_new support in the live code, a ledger updated in the last LEDGER_MAX_AGE_MIN (30) minutes.
# Rollback by hand at any time: endstate.sh rollback  (restores routing.before.A.json = the routing before the first stage) or the kill
# switch (kill_switch true in routing.json, or JOBCRAWL_ROUTE_KILL=1 in made-cycle.service): every board back to legacy at once.
#   endstate.sh [run|status|plan|rollback]     plan = print what the next step would write, write nothing
set -u
J=${JCX_HOME:-$HOME/atlas/jcx}; S=$J/endstate; mkdir -p "$S"
ROUTING=$J/routing.json; LEDGER=$J/ledger-v3.json; CYCLES=${JCX_CYCLES:-$HOME/atlas/logs/cycle}
CODE=${JCX_CODE:-$HOME/atlas/crawl/code/jobcrawl}
OPS=$(cd "$(dirname "$0")" && pwd)
TARGET=${TARGET:-A}; GREEN_NEEDED=${GREEN_NEEDED:-2}; MIN_BOARDS=${MIN_BOARDS:-3}; LEDGER_MAX_AGE_MIN=${LEDGER_MAX_AGE_MIN:-30}
CMD=${1:-run}
log() { echo "$(date -Is) [$(cat "$S/stage" 2>/dev/null || echo 0)] $*" | tee -a "$S/endstate.log" >&2; }
order() { case "$1" in 0) echo 0;; A) echo 1;; B) echo 2;; C) echo 3;; *) echo 9;; esac; }
stage=$(cat "$S/stage" 2>/dev/null || echo 0)

if [ "$CMD" = status ]; then
  echo "stage $stage, target $TARGET, green $(ls "$S"/green.* 2>/dev/null | wc -l), flags: $(ls "$J"/ROLLED_BACK.flag "$J"/ENDSTATE_ROLLED_BACK.flag 2>/dev/null | tr '\n' ' ')"
  tail -5 "$S/endstate.log" 2>/dev/null; exit 0
fi
if [ "$CMD" = rollback ]; then
  [ -f "$S/routing.before.A.json" ] || { log "rollback: nothing to restore (no stage taken)"; exit 1; }
  cp "$S/routing.before.A.json" "$ROUTING.tmp.$$" && mv -f "$ROUTING.tmp.$$" "$ROUTING"
  echo 0 > "$S/stage"; echo "$(date -Is) manual rollback of every stage" > "$J/ENDSTATE_ROLLED_BACK.flag"
  log "ROLLED BACK by hand: routing.json restored from routing.before.A.json"; exit 0
fi

# 1. judge the cycles that finished since the last step (only when a stage was taken)
if [ "$(order "$stage")" -ge 1 ] && [ "$CMD" = run ]; then
  t0=$(cat "$S/stage_at"); touch "$S/checked.txt"
  for c in $(ls "$CYCLES"/cycle_*.log 2>/dev/null | sort); do
    grep -qxF "$c" "$S/checked.txt" && continue
    grep -q '\[cycle\] result:' "$c" || continue
    # a cycle that FINISHED before the step cannot have read the new routing: never judged (29 Nov: a 28 Nov log rolled stage A back)
    if [ "$(stat -c %Y "$c")" -lt "$t0" ]; then echo "$c" >> "$S/checked.txt"; continue; fi
    st=$(date -d "$(head -1 "$c" | cut -d' ' -f1)" +%s 2>/dev/null || echo 0)
    RJ=$ROUTING; pre=0
    if [ "$st" -lt "$t0" ]; then pre=1; RJ="$S/routing.before.$stage.json"; fi   # ran on the old or the new routing: judged on the old
    nb=$(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("|".join(b for b,v in (r.get("boards") or {}).items() if v=="new" and "|" not in b))' "$RJ")
    chk=$(node "$OPS/authority-check.mjs" "$c" --routing "$RJ" --boards "$nb"); rc=$?
    echo "$c" >> "$S/checked.txt"
    log "cycle $(basename "$c")$([ $pre = 1 ] && echo ' (started before the step)'): exit $rc ${chk:0:400}"
    if [ "$rc" = 2 ]; then
      cp "$S/routing.before.$stage.json" "$ROUTING.tmp.$$" && mv -f "$ROUTING.tmp.$$" "$ROUTING"
      echo "$(date -Is) red cycle $(basename "$c") after end-state stage $stage: ${chk:0:300}" > "$J/ENDSTATE_ROLLED_BACK.flag"
      log "ROLLED BACK stage $stage (routing.json restored from routing.before.$stage.json)"
      prev=$(cat "$S/prev_stage" 2>/dev/null || echo 0); echo "$prev" > "$S/stage"
      exit 0
    fi
    [ $pre = 0 ] && touch "$S/green.$stage.$(basename "$c")"
  done
fi

# 2. preconditions for a step
[ -f "$J/ENDSTATE_ROLLED_BACK.flag" ] && { log "stopped: ENDSTATE_ROLLED_BACK.flag ($(head -c 200 "$J/ENDSTATE_ROLLED_BACK.flag"))"; exit 0; }
[ -f "$J/ROLLED_BACK.flag" ] && { log "stopped: ROLLED_BACK.flag of rolling-flip present"; exit 0; }
[ -f "$S/PAUSE" ] && { log "paused: $S/PAUSE"; exit 0; }
case "$stage" in 0) next=A;; A) next=B;; B) next=C;; C) log "done: stage C reached"; exit 0;; esac
[ "$(order "$next")" -le "$(order "$TARGET")" ] || { log "holding at stage $stage (TARGET $TARGET)"; exit 0; }
[ "$next" = C ] && [ "${ALLOW_C:-0}" != 1 ] && { log "holding at stage B: stage C needs ALLOW_C=1 (see the runbook cautions)"; exit 0; }
if [ "$(order "$stage")" -ge 1 ]; then
  g=$(ls "$S"/green."$stage".* 2>/dev/null | wc -l)
  [ "$g" -ge "$GREEN_NEEDED" ] || { log "waiting: $g of $GREEN_NEEDED green cycles after stage $stage"; exit 0; }
fi
[ -f "$J/rolling/PAUSE" ] || { log "waiting: rolling-flip not paused (touch $J/rolling/PAUSE; both write routing.json)"; exit 0; }
grep -q 'wide_new' "$CODE/core/route/authority.mjs" 2>/dev/null || { log "waiting: wide_new not in the live code ($CODE/core/route/authority.mjs)"; exit 0; }
age=$(( ( $(date +%s) - $(stat -c %Y "$LEDGER" 2>/dev/null || echo 0) ) / 60 ))
[ "$age" -le "$LEDGER_MAX_AGE_MIN" ] || { log "waiting: ledger $LEDGER is $age min old (jcx-ledger not running?)"; exit 0; }

# 3. the step: one atomic replace of routing.json, the copy before it kept
out=$(python3 - "$LEDGER" "$ROUTING" "$S/routing.after.$next.json" "$next" "$MIN_BOARDS" <<'PY'
import json, sys, time
led, rout, out, nxt, minb = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
L = json.load(open(led)); r = json.load(open(rout))
if r.get('kill_switch'): print('ERR kill switch set'); sys.exit(0)
prov = r.setdefault('providers', {})
r['allow_new'] = True; r['ledger'] = led
if nxt == 'A':
    tot, ok = {}, {}
    for b, v in L.get('boards', {}).items():
        p = v.get('provider')
        if not p: continue
        tot[p] = tot.get(p, 0) + 1; ok[p] = ok.get(p, 0) + bool(v.get('eligible'))
    todo = sorted(p for p in tot if tot[p] >= minb and ok[p] == tot[p] and prov.get(p) not in ('new', 'legacy'))
    for p in todo: prov[p] = 'new'
    r['wide_new'] = 'eligible'
    note = f'providers new: {len(todo)} ' + ','.join(todo)
elif nxt == 'B':
    todo = sorted(p for p, v in prov.items() if v == 'shadow')
    for p in todo: prov[p] = 'new'
    r['default'] = 'new'; r['wide_new'] = 'eligible'
    note = f'default new; providers shadow->new: {len(todo)}; legacy pins kept: providers {sorted(p for p,v in prov.items() if v=="legacy")}, boards {sorted(b for b,v in (r.get("boards") or {}).items() if v=="legacy")}'
else:
    r['wide_new'] = 'baseline'
    note = 'wide_new baseline'
json.dump(r, open(out, 'w'), indent=1)
print(note)
PY
)
case "$out" in ERR*) log "not stepped: $out"; exit 0 ;; esac
if [ "$CMD" = plan ]; then log "PLAN stage $next: $out (written to $S/routing.after.$next.json only)"; exit 0; fi
cp "$ROUTING" "$S/routing.before.$next.json"
cp "$S/routing.after.$next.json" "$ROUTING.tmp.$$" && mv -f "$ROUTING.tmp.$$" "$ROUTING"
echo "$stage" > "$S/prev_stage"; echo "$next" > "$S/stage"; date +%s > "$S/stage_at"
log "STAGE $next: $out"
if [ "$next" = C ]; then
  log "stage C: still legacy-only (no new-path code exists yet, design 5.3 after 3 Dec): fetch+parse (crawler/providers*.mjs via crawl.mjs),
 triage/filters/probation/crosslist, admission, liveness guard, lifecycle K-miss, 3-day sweep, every writer (scan-history.tsv, jd/,
 catalog, last-new.json, lifecycle/). The new path only vetoes closes. jcx-ledger can be slowed (eligibility no longer gates) once C is green."
fi
