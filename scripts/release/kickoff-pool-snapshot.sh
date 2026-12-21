#!/usr/bin/env bash
# Keeps a sealed copy of the Kick Off pool in the private store, never over an earlier one.
#   scripts/release/kickoff-pool-snapshot.sh before-release|at-rollback <release> <private dir>
# The copy is <private dir>/<purpose>/pool.csv with its pool.seal. That directory appears in one rename, only once the
# copy is whole, its seal is right, the restore's checks pass and the backend it goes back to can deal matches from it;
# any failure leaves nothing under that name and exits non-zero (run the same command again).
# at-rollback first checks the before-release copy the same way: the way back must work before anything else happens.
set -euo pipefail
umask 077
purpose=${1:?purpose: before-release or at-rollback}; release=${2:?release label}; dir=${3:?private directory}
case "$purpose" in before-release|at-rollback) ;; *) echo "purpose must be before-release or at-rollback" >&2; exit 2 ;; esac
[[ "$release" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "release label: letters, digits, . _ - only" >&2; exit 2; }
: "${DATABASE_URL:?DATABASE_URL is not set}"
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
final="$dir/$purpose"
# The copy is the pool's questions and answers: never inside a git checkout (these repos are public).
near="$dir"; while [ ! -d "$near" ]; do near=$(dirname "$near"); done
if git -C "$near" rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "$dir is inside a git checkout: use the private store" >&2; exit 2; fi
mkdir -p -m 700 "$dir"
[ ! -e "$final" ] || { echo "$final exists: never written over" >&2; exit 2; }
if [ "$purpose" = at-rollback ]; then
  [ -f "$dir/before-release/pool.csv" ] && [ -f "$dir/before-release/pool.seal" ] || { echo "$dir has no before-release copy" >&2; exit 2; }
fi
tmp=$(mktemp -d "$dir/.snapshot.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

# The restore's own checks without writing (seal, this release, database, counts), then the dealer of the backend the
# copy goes back to, dealing from the file itself (kickoff-pool-verify.ts). KICKOFF_SNAPSHOT_SMALL=yes accepts a small
# pool on purpose. capture=yes for the copy just made (kept, not restored now: what only matters on the way back is
# reported); capture=no for the before-release copy at rollback, checked as the restore will check it
# (KICKOFF_LEAVE_HELD_OFF=<checksum> when the restore will run with -v leave_held_off=<that checksum>, the held set's
# checksum the refusal printed).
check() {
  local p=$1 copy=$2 capture=$3
  psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -v purpose="$p" -v release="$release" -v seal="$(cat "$copy/pool.seal")" \
    -v small="${KICKOFF_SNAPSHOT_SMALL:-no}" -v check_only=yes -v capture="$capture" -v leave_held_off="${KICKOFF_LEAVE_HELD_OFF:-no}" -f "$here/kickoff-pool-restore.sql" < "$copy/pool.csv" > "$tmp/check.out" 2>&1 \
    && grep -qx 'check OK' "$tmp/check.out" || { echo "$p copy: the restore's checks fail" >&2; cat "$tmp/check.out" >&2; return 1; }
  grep 'WARNING' "$tmp/check.out" >&2 || true
  # The strict check deals from what the restore would leave live (the agreed held rows off); a fresh copy as it is.
  local agreed=no; [ "$capture" = no ] && agreed=${KICKOFF_LEAVE_HELD_OFF:-no}
  # Production before Season 3 has no dealer verifier (docs/KICKOFF-CONTENT-RELEASE.md): the restore's checks only.
  [ -f "$root/scripts/release/kickoff-pool-verify.ts" ] || { echo "(no dealer verifier on this backend: dealing not checked)" >&2; return 0; }
  if ! (cd "$root" && KICKOFF_LEAVE_HELD_OFF="$agreed" npx --no-install tsx scripts/release/kickoff-pool-verify.ts "$p" "$copy/pool.csv"); then
    [ "${KICKOFF_SNAPSHOT_SMALL:-no}" = yes ] && { echo "(KICKOFF_SNAPSHOT_SMALL=yes: kept anyway)" >&2; return 0; }
    echo "$p copy: that backend cannot deal every match from it" >&2; return 1
  fi
}

if [ "$purpose" = at-rollback ]; then check before-release "$dir/before-release" no || exit 3; fi
if ! psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -v purpose="$purpose" -v release="$release" \
  -f "$here/kickoff-pool-snapshot.sql" > "$tmp/pool.csv" 2> "$tmp/psql.err"; then
  echo "the snapshot query failed (psql said):" >&2; cat "$tmp/psql.err" >&2; exit 3
fi
# The seal is psql's only output on stderr: exactly one well-formed line, nothing else (a notice or warning stops it).
seal_re="^v2:$purpose:${release//./\\.}:[0-9]+:[0-9]+:[0-9]+:[0-9a-f]{32}:[0-9]+:[A-Za-z0-9_]+\$"
if [ "$(wc -l < "$tmp/psql.err" | tr -d ' ')" != 1 ] || ! grep -Eq "$seal_re" "$tmp/psql.err"; then
  echo "no clean seal (psql said):" >&2; cat "$tmp/psql.err" >&2; exit 3
fi
mv "$tmp/psql.err" "$tmp/pool.seal"
check "$purpose" "$tmp" yes || exit 3
rm -f "$tmp/check.out"
# Both files or neither: one rename of the directory that holds them.
[ ! -e "$final" ] || { echo "$final appeared meanwhile; nothing kept" >&2; exit 3; }
mv "$tmp" "$final"
echo "snapshot OK: $final/pool.csv ($(cut -d: -f4 "$final/pool.seal") rows)"
