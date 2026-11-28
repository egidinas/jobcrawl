#!/bin/bash
# Shadow batch 2 (ashby, lever, personio, teamtailor), applied once by jcx-batch2.timer (every 10 min) after the greenhouse authority
# watch has ended cleanly. Waits while jcx-flip's state is not "done" and while a made-cycle runs; stops itself (no change) if the flip
# rolled back. Steps, each logged to ~/atlas/jcx/batch2/apply.log:
#   1. baseline import of the new families into shadow-v3 with an import-only routing (greenhouse and the 5 `new` boards never leased);
#   2. routing.json: the 4 providers "shadow", Prosper and Zoox pinned "legacy" (two enabled providers under one name); atomic replace,
#      refused if the kill switch is set; the old file kept as batch2/routing.before.json;
#   3. the ledger unit moves to code 2d51eda (attribution from enabled entries only) via a drop-in.
# Rollback by hand: cp ~/atlas/jcx/batch2/routing.before.json ~/atlas/jcx/routing.json; rm the jcx-ledger drop-in; daemon-reload.
#   shadow-batch2.sh <import-routing.json> <ledger code dir>
set -u
IMPORT_ROUTING=${1:?import routing}; LEDGER_DIR=${2:?ledger dir}
J=$HOME/atlas/jcx; F=$J/flip; B=$J/batch2; mkdir -p "$B"
log() { echo "$(date -Is) $*" >> "$B/apply.log"; }
stop_timer() { systemctl --user stop jcx-batch2.timer >/dev/null 2>&1 || true; }
[ -f "$B/done" ] && { log "already applied"; stop_timer; exit 0; }
st=$(cat "$F/state" 2>/dev/null || echo none)
case "$st" in
  done) ;;
  rolled-back) log "flip rolled back: batch 2 NOT applied"; stop_timer; exit 0 ;;
  *) log "waiting: flip state $st"; exit 0 ;;
esac
[ -f "$J/ROLLED_BACK.flag" ] && { log "ROLLED_BACK.flag present: not applied"; stop_timer; exit 0; }
case "$(systemctl --user is-active made-cycle.service 2>/dev/null)" in active|activating|reloading|deactivating) log "waiting: a made-cycle is running"; exit 0 ;; esac
[ -d "$LEDGER_DIR" ] || { log "FAIL: ledger dir $LEDGER_DIR missing"; stop_timer; exit 1; }
cd "$HOME/atlas/crawl/code" || exit 1
log "step 1: import (code $(git rev-parse --short HEAD))"
if ! node --no-warnings jobcrawl/cli/jobcrawl.mjs import --profile jobcrawl-profile --companies "$HOME/atlas/crawl/code/crawler/companies.json" \
     --data "$J/shadow-v3" --legacy-data "$HOME/atlas/crawl/scan" --boards routed --routing "$IMPORT_ROUTING" --json >> "$B/import.log" 2>&1; then
  log "FAIL: import exit $? (see import.log); routing unchanged"; stop_timer; exit 1
fi
log "step 1 done: $(tail -c 400 "$B/import.log" | tr '\n' ' ')"
cp "$J/routing.json" "$B/routing.before.json"
if ! node -e 'const fs = require("fs"); const [src, out] = process.argv.slice(1); const r = JSON.parse(fs.readFileSync(src, "utf8"));
    if (r.kill_switch) { console.error("kill switch set"); process.exit(3); }
    for (const p of ["ashby", "lever", "personio", "teamtailor"]) r.providers[p] = r.providers[p] ?? "shadow";
    r.boards = r.boards ?? {}; for (const b of ["Prosper", "Zoox"]) r.boards[b] = r.boards[b] ?? "legacy";
    fs.writeFileSync(out, JSON.stringify(r, null, 1));' "$B/routing.before.json" "$B/routing.after.json" 2>> "$B/apply.log"; then
  log "FAIL: routing rewrite refused; routing unchanged"; stop_timer; exit 1
fi
cp "$B/routing.after.json" "$J/routing.json.tmp.$$" && mv -f "$J/routing.json.tmp.$$" "$J/routing.json"
log "step 2 done: routing $(tr -d '\n ' < "$J/routing.json")"
D=$HOME/.config/systemd/user/jcx-ledger.service.d; mkdir -p "$D"
printf '[Unit]\nDescription=JOBCRAWLX: same-fetch parity of the shadow store (shadow-v3; greenhouse, ashby, lever, personio, teamtailor) into the migration ledger (read-only on store and lifecycle state) - code %s\n[Service]\nWorkingDirectory=%s\n' \
  "$(git -C "$LEDGER_DIR" rev-parse --short HEAD 2>/dev/null)" "$LEDGER_DIR" > "$D/batch2.conf"
systemctl --user daemon-reload
log "step 3 done: jcx-ledger drop-in $D/batch2.conf"
touch "$B/done"; log "APPLIED"; stop_timer
