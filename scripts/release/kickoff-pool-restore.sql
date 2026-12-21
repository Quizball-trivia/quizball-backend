-- Puts the Kick Off pool back exactly as one full snapshot holds it (docs/KICKOFF-CONTENT-RELEASE.md, Rollback):
-- every row of the snapshot gets its payload, difficulty, fingerprint, tags and on/off state back; every other Kick Off
-- row goes off. One transaction under the publish lock; it checks the result row by row and commits only if it matches.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v purpose=before-release -v release=<release label> \
--     -v seal="$(cat "$PRIVATE/before-release/pool.seal")" -f scripts/release/kickoff-pool-restore.sql < "$PRIVATE/before-release/pool.csv"
--
-- The snapshot and its seal are made by kickoff-pool-snapshot.sql; they are the pool's content and live in the private
-- store only, never in this repo. Checked before anything changes, else it stops with nothing written: the seal matches
-- the file (an empty or cut file, another file's seal); it is a snapshot of this database, for the purpose and release
-- named here (the at-rollback snapshot cannot stand in for the before-release one); it holds at least 100 live
-- questions of each kind, and 12 categories matches can be dealt from (-v small=yes to restore anyway, on purpose).
-- Without -v seal it does not run. -v check_only=yes runs only these checks ("check OK"); a restore ends "restore OK".
-- These checks are the restore's guard; the full proof that the backend can deal from the copy is kickoff-pool-verify.ts,
-- which the snapshot script runs (and the runbook runs again right before a restore).
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '10s';
-- Every Kick Off publisher's lock order: shows, Weekend League, then publishing (nothing a show or a weekend takes
-- meanwhile can slip in between the check below and the restore).
SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'));
SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'));
SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'));
SELECT set_config('quizball.content_reason', 'Pool restored from a snapshot', true);
CREATE TEMP TABLE pool_snap (item_id text PRIMARY KEY, difficulty text NOT NULL, fingerprint text NOT NULL, payload jsonb NOT NULL, tags text[] NOT NULL, enabled boolean NOT NULL) ON COMMIT DROP;
\copy pool_snap FROM pstdin CSV HEADER
\if :{?small}
\else
\set small no
\endif
\if :{?check_only}
\else
\set check_only no
\endif
\if :{?capture}
\else
\set capture no
\endif
\if :{?leave_held_off}
\else
\set leave_held_off no
\endif
SELECT :'check_only' IN ('yes', 'no') AND :'small' IN ('yes', 'no') AND :'capture' IN ('yes', 'no') AND :'leave_held_off' ~ '^(no|[0-9a-f]{32})$'
       AND NOT (:'capture' = 'yes' AND :'check_only' = 'no') AS flags_ok \gset
\if :flags_ok
\else
DO $$ BEGIN RAISE EXCEPTION '-v check_only, small and capture take yes or no (capture=yes only with check_only=yes), leave_held_off no or the held set''s checksum the refusal printed; nothing written'; END $$;
\endif
-- capture=yes: the snapshot script checking a copy it has just made of the pool as it is (kept, not restored now).
-- What only matters on the way back (the trigger, what shows hold then) is then reported, not refused.
SELECT set_config('quizball.snapshot_seal', :'seal', true), set_config('quizball.snapshot_purpose', :'purpose', true),
       set_config('quizball.snapshot_release', :'release', true), set_config('quizball.snapshot_small', :'small', true),
       set_config('quizball.snapshot_capture', :'capture', true), set_config('quizball.snapshot_leave_held_off', :'leave_held_off', true);
-- What each dealer can parse (its zod schemas, as SQL): the old one (before-release) reads tag numeric with the
-- original keys and four-option questions without `source`; the current one reads tag stat with category/kind/source.
CREATE FUNCTION pg_temp.texts(j jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE WHEN jsonb_typeof(j) = 'object' THEN NOT EXISTS (SELECT 1 FROM jsonb_each(j) e WHERE jsonb_typeof(e.value) <> 'string' OR length(e.value #>> '{}') > 400) ELSE false END $f$;
CREATE FUNCTION pg_temp.only_keys(j jsonb, keys text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE WHEN jsonb_typeof(j) = 'object' THEN NOT EXISTS (SELECT 1 FROM jsonb_object_keys(j) k WHERE k <> ALL (keys)) ELSE false END $f$;
CREATE FUNCTION pg_temp.number_ok(p jsonb, old boolean) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT jsonb_typeof(p) = 'object' AND pg_temp.texts(p->'prompt') AND coalesce(p->'prompt'->>'en', '') <> '' AND pg_temp.texts(p->'unit')
     AND jsonb_typeof(p->'value') = 'number'
     AND CASE WHEN jsonb_typeof(p->'precision') = 'number' THEN (p->>'precision')::numeric IN (0, 1, 2, 3) ELSE false END
     AND CASE WHEN p->'step' IS NULL THEN true WHEN jsonb_typeof(p->'step') = 'number' THEN (p->>'step')::numeric > 0 ELSE false END
     AND CASE WHEN old THEN pg_temp.only_keys(p, ARRAY['id', 'prompt', 'unit', 'value', 'step', 'precision'])
         ELSE pg_temp.only_keys(p, ARRAY['id', 'prompt', 'unit', 'value', 'step', 'precision', 'category', 'kind', 'source'])
              AND jsonb_typeof(p->'category') = 'object' AND pg_temp.only_keys(p->'category', ARRAY['id'])
              AND jsonb_typeof(p->'category'->'id') = 'string' AND length(p->'category'->>'id') BETWEEN 1 AND 64
              AND jsonb_typeof(p->'kind') = 'string' AND length(p->>'kind') BETWEEN 1 AND 40
              AND jsonb_typeof(p->'source') = 'string' AND length(p->>'source') BETWEEN 1 AND 200 END $f$;
CREATE FUNCTION pg_temp.mcq_ok(p jsonb, old boolean) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT jsonb_typeof(p) = 'object' AND pg_temp.only_keys(p, CASE WHEN old THEN ARRAY['id', 'category', 'prompt', 'options', 'correctIndex']
                                                              ELSE ARRAY['id', 'category', 'prompt', 'options', 'correctIndex', 'source'] END)
     AND jsonb_typeof(p->'category') = 'object' AND pg_temp.only_keys(p->'category', ARRAY['id', 'name', 'imageUrl', 'icon'])
     AND jsonb_typeof(p->'category'->'id') = 'string' AND length(p->'category'->>'id') BETWEEN 1 AND 64 AND pg_temp.texts(p->'category'->'name')
     AND jsonb_typeof(p->'category'->'imageUrl') IN ('string', 'null') AND jsonb_typeof(p->'category'->'icon') IN ('string', 'null')
     AND pg_temp.texts(p->'prompt') AND coalesce(p->'prompt'->>'en', '') <> ''
     AND CASE WHEN jsonb_typeof(p->'options') = 'array' THEN jsonb_array_length(p->'options') = 4
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'options') o WHERE NOT pg_temp.texts(o)) ELSE false END
     AND CASE WHEN jsonb_typeof(p->'correctIndex') = 'number' THEN (p->>'correctIndex')::numeric IN (0, 1, 2, 3) ELSE false END
     AND (old OR p->'source' IS NULL OR jsonb_typeof(p->'source') = 'string' AND length(p->>'source') BETWEEN 1 AND 200) $f$;
-- The seal first: nothing below means anything for a copy that is not the one sealed.
DO $$
DECLARE got text;
BEGIN
  SELECT 'v2:' || current_setting('quizball.snapshot_purpose') || ':' || current_setting('quizball.snapshot_release') || ':' || count(*)
         || ':' || count(*) FILTER (WHERE enabled AND tags @> ARRAY['mcq']) || ':' || count(*) FILTER (WHERE enabled AND NOT tags @> ARRAY['mcq']) || ':'
         || md5(coalesce(string_agg(item_id || '|' || difficulty || '|' || fingerprint || '|' || md5(payload::text) || '|' || array_to_string(tags, ',') || '|' || enabled, E'\n' ORDER BY item_id), ''))
         || ':' || (SELECT system_identifier FROM pg_control_system()) || ':' || current_database()
    INTO got FROM pool_snap;
  IF got IS DISTINCT FROM current_setting('quizball.snapshot_seal') THEN
    RAISE EXCEPTION 'The snapshot does not match its seal (purpose, release, rows, checksum or database): % against %; nothing written', got, current_setting('quizball.snapshot_seal');
  END IF;
END $$;
-- With the one-live-copy trigger installed, a wording live on two rows of the copy cannot come back on both: said
-- before anything changes (and by the snapshot script at rollback, before the old backend goes out).
DO $$
DECLARE twice integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'room_pool_zone_prompt_once_update' AND tgrelid = 'public.room_pool'::regclass) THEN
    EXECUTE $q$SELECT count(*) FROM (SELECT public.zone_prompt_key(payload->'prompt'->>'en') FROM pool_snap WHERE enabled GROUP BY 1 HAVING count(*) > 1) d$q$ INTO twice;
    IF twice > 0 AND current_setting('quizball.snapshot_capture') = 'yes' THEN
      RAISE WARNING '% wordings are live on more than one row of this copy: restoring it will need the one-live-copy trigger rolled back first (docs/KICKOFF-CONTENT-RELEASE.md, Rollback)', twice;
    ELSIF twice > 0 THEN
      RAISE EXCEPTION '% wordings are live on more than one row of the copy, and the one-live-copy trigger would keep the second off: roll the trigger back first (docs/KICKOFF-CONTENT-RELEASE.md, Rollback); nothing written', twice;
    END IF;
  END IF;
END $$;
-- What a show or a Weekend League holds now must not come back live (content-checks.ts heldElsewhere, the same test):
-- its bank question by id, as itself (zq-) or made into a number (zs-), or its wording in any language as a stored
-- pack or a league question reads it, compared as zone_prompt_key compares (written out: that function may be rolled
-- back). On the way back the restore stops with the count and the held set's checksum; -v leave_held_off=<that
-- checksum> puts exactly those rows back switched off, and stops if the set has changed since.
DO $$
DECLARE held integer; packs text; held_sum text; held_ids text;
BEGIN
  IF current_setting('quizball.snapshot_capture') = 'yes' THEN RETURN; END IF;
  packs := CASE WHEN to_regclass('public.wl_show_packs') IS NULL THEN 'SELECT NULL::jsonb AS doc WHERE false' ELSE 'SELECT pack AS doc FROM wl_show_packs' END
        || CASE WHEN to_regclass('harness.show_packs') IS NULL THEN '' ELSE ' UNION ALL SELECT pack FROM harness.show_packs UNION ALL SELECT questions FROM harness.show_packs' END
        || CASE WHEN to_regclass('public.wl_questions') IS NULL THEN '' ELSE ' UNION ALL SELECT payload FROM wl_questions' END;
  EXECUTE format($q$
    CREATE TEMP TABLE held_now ON COMMIT DROP AS
    WITH packs AS (%s),
    ids AS (
      SELECT h.value #>> '{}' AS id FROM packs, jsonb_path_query(packs.doc, '$.**.source_question_id') AS h(value) WHERE jsonb_typeof(h.value) = 'string'
      UNION SELECT h.value #>> '{}' FROM packs, jsonb_path_query(packs.doc, '$.**.source_id') AS h(value) WHERE jsonb_typeof(h.value) = 'string'
      %s
    ),
    pool_ids AS (SELECT 'zq-' || left(encode(sha256(convert_to(id, 'UTF8')), 'hex'), 16) AS item_id FROM ids
                 UNION SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || id, 'UTF8')), 'hex'), 16) FROM ids),
    show_prompts AS (
      SELECT DISTINCT lower(btrim(regexp_replace(normalize(coalesce(h.value #>> '{}', ''), NFC), '[[:space:]]+', ' ', 'g'))) AS text
        FROM packs, jsonb_path_query(packs.doc, 'strict $.**.prompt.*') AS h(value) WHERE jsonb_typeof(h.value) = 'string')
    SELECT s.item_id FROM pool_snap s
     WHERE s.enabled AND (s.item_id IN (SELECT item_id FROM pool_ids)
        OR EXISTS (SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(s.payload->'prompt') = 'object' THEN s.payload->'prompt' ELSE '{}'::jsonb END) AS p(locale, text)
                   JOIN show_prompts sp ON sp.text = lower(btrim(regexp_replace(normalize(coalesce(p.text, ''), NFC), '[[:space:]]+', ' ', 'g')))))$q$,
    packs, CASE WHEN to_regclass('public.wl_questions') IS NULL THEN '' ELSE 'UNION SELECT source_question_id::text FROM wl_questions WHERE source_question_id IS NOT NULL' END);
  SELECT count(*), md5(coalesce(string_agg(item_id, ',' ORDER BY item_id), '')), left(string_agg(item_id, ', ' ORDER BY item_id), 2000)
    INTO held, held_sum, held_ids FROM held_now;
  IF held = 0 AND current_setting('quizball.snapshot_leave_held_off') <> 'no' THEN
    RAISE EXCEPTION 'Nothing the copy has live is held now, but -v leave_held_off was given: the held rows changed since they were agreed; run it again without it; nothing written';
  END IF;
  IF held = 0 THEN RETURN; END IF;
  IF current_setting('quizball.snapshot_leave_held_off') = held_sum THEN
    UPDATE pool_snap SET enabled = false WHERE item_id IN (SELECT item_id FROM held_now);
    RAISE WARNING '% rows of the copy are held by a show or a Weekend League now (as agreed, checksum %): they are put back switched off: %', held, held_sum, held_ids;
  ELSIF current_setting('quizball.snapshot_leave_held_off') <> 'no' THEN
    RAISE EXCEPTION 'The held rows changed since they were agreed: now % rows, checksum % (%); agree again; nothing written', held, held_sum, held_ids;
  ELSE
    RAISE EXCEPTION '% rows the copy has live are held by a show or a Weekend League now (%); -v leave_held_off=% puts exactly these back switched off; nothing written', held, held_ids, held_sum;
  END IF;
END $$;
-- Matches can be dealt from what will be live (after any held rows went off above), by the dealer of the backend it
-- goes back to (what that dealer can parse, and its quotas): at least 100 live questions of each kind, 12 categories
-- with 10 four-option questions each, and the number questions that dealer reads. The old dealer (before-release)
-- takes up to 10 easy, 12 medium and 8 hard tag-numeric questions and needs 10; the current one (at-rollback) needs 4
-- tag-stat questions in each dealt category.
DO $$
DECLARE oldnum integer; mcq integer; num integer; playable integer;
BEGIN
  SELECT count(*) FILTER (WHERE enabled AND tags @> ARRAY['mcq']), count(*) FILTER (WHERE enabled AND NOT tags @> ARRAY['mcq']) INTO mcq, num FROM pool_snap;
  IF (mcq < 100 OR num < 100) AND current_setting('quizball.snapshot_small') <> 'yes' THEN
    RAISE EXCEPTION 'The snapshot holds only % live four-option and % live number questions; -v small=yes to restore it anyway; nothing written', mcq, num;
  END IF;
  SELECT count(*) INTO playable FROM (
    SELECT payload->'category'->>'id' AS c FROM pool_snap WHERE enabled AND difficulty IN ('easy', 'medium', 'hard') AND payload->'category'->>'id' IS NOT NULL
       AND length(item_id) BETWEEN 1 AND 64 GROUP BY 1
    HAVING count(*) FILTER (WHERE tags @> ARRAY['mcq'] AND pg_temp.mcq_ok(payload, current_setting('quizball.snapshot_purpose') = 'before-release')) >= 10
       AND (current_setting('quizball.snapshot_purpose') = 'before-release'
            OR count(*) FILTER (WHERE tags @> ARRAY['stat'] AND pg_temp.number_ok(payload, false)) >= 4)) x;
  SELECT least(count(*) FILTER (WHERE difficulty = 'easy'), 10) + least(count(*) FILTER (WHERE difficulty = 'medium'), 12)
         + least(count(*) FILTER (WHERE difficulty = 'hard'), 8)
    INTO oldnum FROM pool_snap WHERE enabled AND tags @> ARRAY['numeric'] AND length(item_id) BETWEEN 1 AND 64 AND pg_temp.number_ok(payload, true);
  IF playable < 12 AND current_setting('quizball.snapshot_small') <> 'yes' THEN
    RAISE EXCEPTION 'Only % categories of the snapshot can be dealt (12 needed); -v small=yes to restore it anyway; nothing written', playable;
  END IF;
  IF current_setting('quizball.snapshot_purpose') = 'before-release' AND oldnum < 10 AND current_setting('quizball.snapshot_small') <> 'yes' THEN
    RAISE EXCEPTION 'The old dealer can take only % of the snapshot''s number questions (10 needed); -v small=yes to restore it anyway; nothing written', oldnum;
  END IF;
END $$;
SELECT count(*) AS snapshot_rows, count(*) FILTER (WHERE enabled) AS snapshot_live FROM pool_snap;
-- -v check_only=yes: the checks above only (the snapshot script runs this on the copy it just made); nothing written.
\if :check_only
ROLLBACK;
\echo check OK
\quit
\endif
-- Everything off first: a wording moves back to the question that held it whatever order the rows come in.
UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = 'zone_match' AND enabled;
UPDATE room_pool p SET difficulty = s.difficulty, fingerprint = s.fingerprint, payload = s.payload, tags = s.tags, updated_at = now()
  FROM pool_snap s WHERE p.game = 'zone_match' AND p.item_id = s.item_id
   AND (p.difficulty, p.fingerprint, p.payload, p.tags) IS DISTINCT FROM (s.difficulty, s.fingerprint, s.payload, s.tags);
INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled)
SELECT 'zone_match', s.item_id, s.difficulty, s.fingerprint, s.payload, s.tags, false FROM pool_snap s
ON CONFLICT (game, item_id) DO NOTHING;
UPDATE room_pool p SET enabled = true, updated_at = now() FROM pool_snap s WHERE p.game = 'zone_match' AND p.item_id = s.item_id AND s.enabled;
-- Row by row: anything not exactly as the snapshot holds it (the one-live-copy trigger keeping a second copy off, too)
-- stops the restore here, before COMMIT.
DO $$
DECLARE wrong integer;
BEGIN
  SELECT count(*) INTO wrong FROM room_pool p LEFT JOIN pool_snap s USING (item_id)
   WHERE p.game = 'zone_match' AND (s.item_id IS NULL AND p.enabled
      OR s.item_id IS NOT NULL AND (p.difficulty, p.fingerprint, p.payload, p.tags, p.enabled) IS DISTINCT FROM (s.difficulty, s.fingerprint, s.payload, s.tags, s.enabled));
  IF wrong > 0 THEN RAISE EXCEPTION '% Kick Off rows differ from the snapshot after the restore; nothing written', wrong; END IF;
END $$;
SELECT count(*) FILTER (WHERE enabled) AS live_now, count(*) FILTER (WHERE enabled AND tags @> ARRAY['mcq']) AS live_mcq,
       count(*) FILTER (WHERE enabled AND NOT tags @> ARRAY['mcq']) AS live_numbers
  FROM room_pool WHERE game = 'zone_match';
COMMIT;
\echo restore OK
