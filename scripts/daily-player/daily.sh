#!/usr/bin/env bash
# The daily player on the data server, started by quizball-daily-player.service. The unit tells HQ how it ended, so a run
# that was killed is told too: until the last line here, the word left for HQ is "Not finished".
set -uo pipefail
OUT=${DAILY_PLAYER_OUT:?folder for the reports}/$(TZ=Asia/Tbilisi date +%F)
PARTS=5 START_WITH=3500 STOP_BELOW=${DAILY_PLAYER_STOP_BELOW:-1000}
word=${QUIZBALL_MAKERS_HOME:-$HOME}/.local/state/quizball-makers/daily-player.says
mkdir -p "$OUT" "$(dirname "$word")"
tell() { printf '%s\n' "$1" > "$word.new" && mv "$word.new" "$word"; }
free() { bash scripts/daily-player/free-memory.sh; }
busy() { [ -n "${DAILY_PLAYER_AFTER:-}" ] && systemctl --user show -p ActiveState --value "$DAILY_PLAYER_AFTER" | grep -q '^activ'; }
tell 'failed: Not finished: it was stopped half way, so nobody knows about the games it did not reach.'
# Ten minutes for the job before it to end and for memory to come free; later it would meet the jobs of the morning.
for _ in $(seq 1 60); do busy || { [ "$(free)" -ge $START_WITH ] && break; }; sleep "${DAILY_PLAYER_WAIT:-10}"; done
if busy; then tell "failed: Not started: $DAILY_PLAYER_AFTER is still running."; exit 1; fi
room=$(free)
if [ "$room" -lt $START_WITH ]; then tell "failed: Not started: only $room MB of memory free."; exit 1; fi
export DATABASE_URL; DATABASE_URL=$(cat "${CREDENTIALS_DIRECTORY:?}"/prod-read)

short=
# One part, watched: when others need the memory it goes, and what it did not reach is named in the report.
part() {
  setsid npx tsx scripts/daily-player/run.ts --out "$OUT" --part "$1/$PARTS" --known "$DAILY_PLAYER_OUT/known.json" --womens-side "$DAILY_PLAYER_OUT/womens-side.json" > "$OUT/log-$1" 2>&1 &
  local pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 3
    room=$(free)
    if [ "$room" -lt "$STOP_BELOW" ]; then short="Stopped by itself: only $room MB of memory were left. "; kill -KILL -- "-$pid" 2>/dev/null; fi
  done
  wait "$pid" 2>/dev/null
}
# One process after another: all games in one, or a third of them, need more memory than this job may have.
rm -rf "$OUT"/part-[1-9]
for n in $(seq 1 $PARTS); do [ -n "$short" ] || part "$n"; done
rm -f "$OUT/says"
npx tsx scripts/daily-player/run.ts --out "$OUT" --merge $PARTS > "$OUT/log" 2>&1
if [ $? = 0 ] && [ ! -s "$OUT/faults.jsonl" ]; then result=ok; else result=failed; fi
tell "$result: $short$(cat "$OUT/says" 2>/dev/null || echo 'Not finished: the report could not be written.')"
