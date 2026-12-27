#!/usr/bin/env bash
# The daily player on the data server, started by quizball-daily-player.service. The unit tells HQ how it ended, so a run
# that was killed is told too: until the last line here, the word left for HQ is "Not finished".
set -uo pipefail
OUT=${DAILY_PLAYER_OUT:?folder for the reports}/$(TZ=Asia/Tbilisi date +%F)
word=${QUIZBALL_MAKERS_HOME:-$HOME}/.local/state/quizball-makers/daily-player.says
mkdir -p "$OUT" "$(dirname "$word")"
tell() { printf '%s\n' "$1" > "$word.new" && mv "$word.new" "$word"; }
tell 'failed: Not finished: it was stopped half way, so nobody knows about the games it did not reach.'
for _ in $(seq 1 60); do free=$(bash scripts/daily-player/free-memory.sh); [ "$free" -ge 3500 ] && break; sleep 10; done
if [ "$free" -lt 3500 ]; then tell "failed: Not started: only $free MB of memory free."; exit 1; fi
export DATABASE_URL; DATABASE_URL=$(cat "${CREDENTIALS_DIRECTORY:?}"/ttt-production)
# Three processes, one after another: all games in one need more memory than this job may have.
rm -rf "$OUT"/part-[1-3]
for n in 1 2 3; do npx tsx scripts/daily-player/run.ts --out "$OUT" --part "$n/3" --known "$DAILY_PLAYER_OUT/known.json" > "$OUT/log-$n" 2>&1; done
rm -f "$OUT/says"
npx tsx scripts/daily-player/run.ts --out "$OUT" --merge 3 > "$OUT/log" 2>&1
if [ $? = 0 ] && [ ! -s "$OUT/faults.jsonl" ]; then result=ok; else result=failed; fi
tell "$result: $(cat "$OUT/says" 2>/dev/null || echo 'Not finished: the report could not be written.')"
