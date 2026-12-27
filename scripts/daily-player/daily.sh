#!/usr/bin/env bash
# The daily player on the data server, started by quizball-daily-player.service. The unit tells HQ how it ended, so a run
# that was killed is told too: until the last line here, the word left for HQ is "Not finished".
set -uo pipefail
OUT=${DAILY_PLAYER_OUT:?folder for the reports}/$(TZ=Asia/Tbilisi date +%F)
word=${QUIZBALL_MAKERS_HOME:-$HOME}/.local/state/quizball-makers/daily-player.says
mkdir -p "$OUT" "$(dirname "$word")"
tell() { printf '%s\n' "$1" > "$word.new" && mv "$word.new" "$word"; }
tell 'failed: Not finished: it was stopped half way, so nobody knows about the games it did not reach.'
free=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
if [ "$free" -lt 3500 ]; then tell "failed: Not started: only $free MB of memory free."; exit 1; fi
export DATABASE_URL; DATABASE_URL=$(cat "${CREDENTIALS_DIRECTORY:?}"/ttt-production)
if npx tsx scripts/daily-player/run.ts --out "$OUT" --known "$DAILY_PLAYER_OUT/known.json" > "$OUT/log" 2>&1 && [ -s "$OUT/says" ]; then
  if [ -s "$OUT/faults.jsonl" ]; then tell "failed: $(cat "$OUT/says")"; else tell "ok: $(cat "$OUT/says")"; fi
else
  tell "failed: Not finished: $(tail -1 "$OUT/log" | sed -E 's#postgres[^ ]*@#X@#g' | cut -c1-200)"
  exit 1
fi
