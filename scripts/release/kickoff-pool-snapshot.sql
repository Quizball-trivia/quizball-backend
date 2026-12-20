-- A full snapshot of the Kick Off pool for kickoff-pool-restore.sql (docs/KICKOFF-CONTENT-RELEASE.md), with its seal:
-- the rows go to stdout as CSV, the seal to stderr. The seal names what the snapshot is for (-v purpose: before-release
-- or at-rollback) and which release (-v release), and holds its rows, live rows by kind, a checksum of every row and
-- which database it is. Both are read in one read-only transaction, so they describe the same pool.
--
--   psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -v purpose=before-release -v release=<release label> \
--     -f scripts/release/kickoff-pool-snapshot.sql > copy.csv 2> copy.seal   (run it through kickoff-pool-snapshot.sh)
--
-- The snapshot is the pool's content: private store only, never this repo.
\set ON_ERROR_STOP on
SELECT CASE WHEN :'purpose' IN ('before-release', 'at-rollback') AND :'release' ~ '^[A-Za-z0-9._-]{1,40}$' THEN 1 END AS fine \gset
\if :{?fine}
\else
DO $$ BEGIN RAISE EXCEPTION 'Give -v purpose=before-release or at-rollback and -v release=<short label: letters, digits, . _ ->; nothing read'; END $$;
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\copy (SELECT item_id, difficulty, fingerprint, payload, tags, enabled FROM room_pool WHERE game = 'zone_match' ORDER BY item_id) TO pstdout CSV HEADER
SELECT 'v2:' || :'purpose' || ':' || :'release' || ':' || count(*) || ':' || count(*) FILTER (WHERE enabled AND tags @> ARRAY['mcq'])
       || ':' || count(*) FILTER (WHERE enabled AND NOT tags @> ARRAY['mcq']) || ':'
       || md5(coalesce(string_agg(item_id || '|' || difficulty || '|' || fingerprint || '|' || md5(payload::text) || '|' || array_to_string(tags, ',') || '|' || enabled, E'\n' ORDER BY item_id), ''))
       || ':' || (SELECT system_identifier FROM pg_control_system()) || ':' || current_database() AS seal
  FROM room_pool WHERE game = 'zone_match' \gset
\warn :seal
COMMIT;
