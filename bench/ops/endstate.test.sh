#!/bin/bash
# Fixture test of endstate.sh and the wide-aware authority-check.mjs, in a temp folder only (JCX_HOME/JCX_CYCLES/JCX_CODE point there;
# nothing under $HOME/atlas is read or written). Linux (python3, GNU date/stat).   bash bench/ops/endstate.test.sh -> PASS or FAIL: ...
set -u
OPS=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); export JCX_HOME=$T/jcx JCX_CYCLES=$T/cycles JCX_CODE=$T/code
mkdir -p "$JCX_HOME/rolling" "$JCX_CYCLES" "$JCX_CODE/core/route"
fail() { echo "FAIL: $*"; tail -5 "$JCX_HOME/endstate/endstate.log" 2>/dev/null; exit 1; }
R=$JCX_HOME/routing.json; L=$JCX_HOME/ledger-v3.json
echo '{"schema":"routing/v1","kill_switch":false,"allow_new":true,"default":"legacy","providers":{"greenhouse":"shadow","lever":"shadow","ashby":"shadow"},"boards":{"G1":"new","Pin":"legacy"}}' > "$R"
python3 - "$L" <<'PY'
import json, sys
B = {f'G{i}': {'provider': 'greenhouse', 'eligible': True} for i in range(1, 5)}
B.update({f'L{i}': {'provider': 'lever', 'eligible': i < 3} for i in range(1, 5)})
B.update({f'A{i}': {'provider': 'ashby', 'eligible': True} for i in range(1, 3)})   # 2 boards < MIN_BOARDS 3
json.dump({'schema': 'ledger/v1', 'boards': B}, open(sys.argv[1], 'w'))
PY
cp "$R" "$T/orig.json"
run() { TARGET=${TARGET:-A} bash "$OPS/endstate.sh" "$@" 2>/dev/null; }
last() { tail -1 "$JCX_HOME/endstate/endstate.log"; }
SUM='[authority] boards routed new 3, decided 3 (committed 3, not reached 0, errors 0), closed by the new path 1, kept open 0, legacy fallback rows 0, no baseline 0, lease busy 0, failed reads 0, setup failed 0, low memory 0, provider routes refused 0'
cycle() {  # cycle <name> <summary line>: a finished cycle log that starts now
  { echo "$(date -Is) [cycle] start"; echo "$2"; echo "[shadow] boards shadowed 1"; echo "$(date -Is) [cycle] result: OK"; } > "$JCX_CYCLES/cycle_$1.log"; }

# preconditions
run; last | grep -q 'rolling-flip not paused' || fail "should wait for the rolling PAUSE: $(last)"
touch "$JCX_HOME/rolling/PAUSE"
run; last | grep -q 'wide_new not in the live code' || fail "should wait for the code: $(last)"
echo 'wide_new' > "$JCX_CODE/core/route/authority.mjs"
touch -d '-2 hours' "$L"; run; last | grep -q 'ledger .* min old' || fail "should wait for a fresh ledger: $(last)"
touch "$L"
# plan writes nothing
run plan; cmp -s "$R" "$T/orig.json" || fail "plan changed routing.json"
# stage A
run; last | grep -q 'STAGE A: providers new: 1 greenhouse' || fail "stage A: $(last)"
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["providers"]=={"greenhouse":"new","lever":"shadow","ashby":"shadow"} and r["wide_new"]=="eligible" and r["ledger"].endswith("ledger-v3.json") and r["boards"]["Pin"]=="legacy" and r["default"]=="legacy"' "$R" || fail "stage A routing"
cmp -s "$JCX_HOME/endstate/routing.before.A.json" "$T/orig.json" || fail "before-copy A"
# checker: an old-code line (no wide part) is red under wide routes; a wide line is green
sleep 1
node "$OPS/authority-check.mjs" <(echo "$SUM") --routing "$R" >/dev/null; [ $? = 2 ] || fail "old-code line under wide routes not red"
W="$SUM, wide routes (eligible) seen 4, taken 3, not yet eligible 1, ledger unreadable 0"
node "$OPS/authority-check.mjs" <(echo "$W") --routing "$R" >/dev/null || fail "wide line not green"
node "$OPS/authority-check.mjs" <(echo "${W/ledger unreadable 0/ledger unreadable 4}") --routing "$R" >/dev/null; [ $? = 2 ] || fail "ledger unreadable not red"
# one green cycle is not enough; two are
cycle a "$W"; TARGET=B run; last | grep -q 'waiting: 1 of 2 green' || fail "gate after 1 green: $(last)"
cycle b "$W"; touch "$L"; TARGET=B run; last | grep -q 'STAGE B: default new; providers shadow->new: 2' || fail "stage B: $(last)"
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["default"]=="new" and set(r["providers"].values())=={"new"} and r["boards"]["Pin"]=="legacy"' "$R" || fail "stage B routing"
# target holds
sleep 1; cycle c "$W"; cycle d "$W"; touch "$L"; TARGET=B run; last | grep -q 'holding at stage B' || fail "target B not held: $(last)"
# a red cycle after B restores the routing before B and stops
sleep 1; cycle e "${W/kept open 0/kept open 2}"; TARGET=C run
grep -q 'ROLLED BACK stage B' "$JCX_HOME/endstate/endstate.log" || fail "no rollback on red"
cmp -s "$R" "$JCX_HOME/endstate/routing.before.B.json" || fail "routing not restored to before B"
[ "$(cat "$JCX_HOME/endstate/stage")" = A ] || fail "stage not back to A"
[ -f "$JCX_HOME/ENDSTATE_ROLLED_BACK.flag" ] || fail "no flag"
touch "$L"; TARGET=C run; last | grep -q 'stopped: ENDSTATE_ROLLED_BACK.flag' || fail "steps after a rollback: $(last)"
# manual rollback restores the original
run rollback; cmp -s "$R" "$T/orig.json" || fail "manual rollback did not restore the original routing"
# kill switch in the routing: no step
rm -f "$JCX_HOME/ENDSTATE_ROLLED_BACK.flag"; python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); r["kill_switch"]=True; json.dump(r,open(sys.argv[1],"w"))' "$R"
cp "$R" "$T/killed.json"; touch "$L"; run; last | grep -q 'not stepped: ERR kill switch' || fail "stepped with the kill switch: $(last)"
cmp -s "$R" "$T/killed.json" || fail "routing changed under the kill switch"
echo "PASS ($T)"
