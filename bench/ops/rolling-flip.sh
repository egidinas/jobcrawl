#!/bin/bash
# Rolling authority cut-over (owner 2026-11-29: "we want the new system to be the only system asap"), run by jcx-rolling.timer
# every 10 min. Each run:
#   1. judges every cycle log that finished and STARTED after the last step with authority-check.mjs over all boards routed
#      "new"; a red cycle restores routing.json from the copy taken before the last step, writes ROLLED_BACK.flag and pauses;
#   2. if the last step has at least one green cycle that STARTED after it (or there was no step yet), routes EVERY ledger-eligible board that is not "new" yet and not pinned "legacy" to "new" in one
#      atomic replace (allow_new true; providers and every other key kept), keeping routing.before.<n>.json.
# Pause by hand: touch ~/atlas/jcx/rolling/PAUSE. State and log in ~/atlas/jcx/rolling/.
set -u
J=$HOME/atlas/jcx; R=$J/rolling; mkdir -p "$R"
ROUTING=$J/routing.json; LEDGER=$J/ledger-v3.json; CYCLES=$HOME/atlas/logs/cycle
OPS=$(cd "$(dirname "$0")" && pwd)
MAX_STEP=${MAX_STEP:-400}            # boards per step; the rest come next step
log() { echo "$(date -Is) $*" >> "$R/rolling.log"; }
[ -f "$J/ROLLED_BACK.flag" ] && { log "paused: ROLLED_BACK.flag present ($(head -c 200 "$J/ROLLED_BACK.flag"))"; exit 0; }
[ -f "$R/PAUSE" ] && { log "paused: $R/PAUSE"; exit 0; }
# first run: only cycles that start from now on are judged (older logs predate any routing this script made)
[ -f "$R/last_step_at" ] || { date +%s > "$R/last_step_at"; echo 0 > "$R/last_step"; log "started: judging cycles from now on"; }
last=$(cat "$R/last_step" 2>/dev/null || echo 0); t0=$(cat "$R/last_step_at" 2>/dev/null || echo 0)
touch "$R/checked.txt"
new_boards() { python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("|".join(b for b,v in (r.get("boards") or {}).items() if v=="new" and "|" not in b))' "$ROUTING"; }

# 1. judge finished cycles that started after the last step
for c in $(ls "$CYCLES"/cycle_*.log 2>/dev/null | sort); do
  grep -qxF "$c" "$R/checked.txt" && continue
  grep -q '\[cycle\] result:' "$c" || continue
  st=$(date -d "$(head -1 "$c" | cut -d' ' -f1)" +%s 2>/dev/null || echo 0)
  pre=0
  if [ "$st" -lt "$t0" ]; then
    # started before the last step: routing is read once per cycle mid-way, so it ran on the old or the new routing; judge it
    # against the routing it started with (step 0 = nothing of ours to judge); it never counts as the step's green cycle
    if [ "$last" -eq 0 ] || [ ! -f "$R/routing.before.$last.json" ]; then echo "$c" >> "$R/checked.txt"; continue; fi
    pre=1; RJ="$R/routing.before.$last.json"
  else
    RJ="$ROUTING"
  fi
  chk=$(node "$OPS/authority-check.mjs" "$c" --routing "$RJ" --boards "$(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("|".join(b for b,v in (r.get("boards") or {}).items() if v=="new" and "|" not in b))' "$RJ")"); rc=$?
  echo "$c" >> "$R/checked.txt"
  log "cycle $(basename "$c"): exit $rc ${chk:0:400}"
  if [ "$rc" = 2 ]; then
    if [ "$last" -gt 0 ] && [ -f "$R/routing.before.$last.json" ]; then
      cp "$R/routing.before.$last.json" "$ROUTING.tmp.$$" && mv -f "$ROUTING.tmp.$$" "$ROUTING"
      log "ROLLED BACK step $last (routing.json restored from routing.before.$last.json)"
    fi
    echo "$(date -Is) red cycle $(basename "$c") after rolling step $last: ${chk:0:300}" > "$J/ROLLED_BACK.flag"
    exit 0
  fi
  [ "$last" -gt 0 ] && [ "$pre" = 0 ] && touch "$R/green.$last"
done

# 2. next step
if [ "$last" -gt 0 ] && [ ! -f "$R/green.$last" ]; then log "waiting: no green cycle yet after step $last"; exit 0; fi
step=$((last + 1))
cp "$ROUTING" "$R/routing.before.$step.json"
out=$(python3 - "$LEDGER" "$ROUTING" "$R/routing.after.$step.json" "$MAX_STEP" <<'PY'
import json, sys
led, rout, out, cap = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
L = json.load(open(led)); r = json.load(open(rout))
if r.get('kill_switch'):
    print('ERR kill switch set'); sys.exit(0)
boards = r.setdefault('boards', {})
todo = sorted(b for b, v in L.get('boards', {}).items() if v.get('eligible') and boards.get(b) not in ('new', 'legacy'))[:cap]
for b in todo:
    boards[b] = 'new'
r['allow_new'] = True
json.dump(r, open(out, 'w'), indent=1)
print(f'{len(todo)} ' + '|'.join(todo))
PY
)
case "$out" in ERR*) log "not stepped: $out"; exit 0 ;; esac
n=${out%% *}
if [ "${n:-0}" = 0 ]; then log "nothing new eligible ($(new_boards | tr '|' '\n' | grep -c .) boards new)"; rm -f "$R/routing.before.$step.json" "$R/routing.after.$step.json"; exit 0; fi
cp "$R/routing.after.$step.json" "$ROUTING.tmp.$$" && mv -f "$ROUTING.tmp.$$" "$ROUTING"
echo "$step" > "$R/last_step"; date +%s > "$R/last_step_at"
log "STEP $step: $n boards routed new (total new now $(new_boards | tr '|' '\n' | grep -c .)): ${out#* }"
