#!/bin/bash
set -euo pipefail
export HQ_FIXTURE_SOCKET
HQ_FIXTURE_SOCKET=$(mktemp -d /private/tmp/hq-test.XXXXXXXX)
initdb -D "$HQ_FIXTURE_SOCKET/db" -U postgres -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$HQ_FIXTURE_SOCKET/db" -l "$HQ_FIXTURE_SOCKET/server.log" -o "-k $HQ_FIXTURE_SOCKET -h '' -p 55765" -w start >/dev/null
trap 'pg_ctl -D "$HQ_FIXTURE_SOCKET/db" -m fast -w stop >/dev/null && rm -rf -- "$HQ_FIXTURE_SOCKET"' EXIT
node --import tsx scripts/hq-clickhouse/fixture.mjs
