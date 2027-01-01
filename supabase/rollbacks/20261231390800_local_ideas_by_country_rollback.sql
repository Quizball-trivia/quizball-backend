-- Undoes 20261231390800_local_ideas_by_country.sql.
--
-- FIRST THE SERVERS, THEN THIS FILE. THE BACKEND THAT CAME WITH THE MIGRATION READS harness.local_desk_ideas.place AND
-- harness.local_ideas_missing() EVEN WHILE EVERYTHING IS SWITCHED OFF. RUN THIS ONLY WHEN THE BACKEND FROM BEFORE IS BACK AND EVERY NEWER
-- DEPLOYMENT IS "REMOVED" ON RAILWAY (UP TO 30 MINUTES), OR THE LOCAL PAGE OF HQ STOPS OPENING. NOTHING HERE CAN CHECK THAT.
--
-- Before it: local_desk.ideas.by_country to false. Lost: the jobs of single countries, what was thrown away, and the reasons "one club"
-- and "wrong date" of declined ideas (the no itself stays).
BEGIN;
SET LOCAL lock_timeout = '3s';
DELETE FROM harness.local_desk_jobs WHERE kind = 'local_ideas' AND country IS NOT NULL;
UPDATE harness.local_desk_ideas SET decline_reason = NULL WHERE decline_reason IN ('one_club', 'wrong_date');
DROP INDEX harness.local_desk_jobs_ideas_once;
ALTER TABLE harness.local_desk_jobs DROP COLUMN dropped;
ALTER TABLE harness.local_desk_jobs ADD CONSTRAINT local_desk_jobs_idea_day_key UNIQUE (idea_day);
ALTER TABLE harness.local_desk_ideas DROP COLUMN kind, DROP COLUMN place,
  DROP CONSTRAINT local_desk_ideas_decline_reason_check,
  ADD CONSTRAINT local_desk_ideas_decline_reason_check CHECK (decline_reason IN ('club_history', 'wrong_timing', 'not_local', 'wrong_level'));
CREATE OR REPLACE FUNCTION harness.claim_local_desk_job(p_worker text, p_lease_seconds integer, p_games text[]) RETURNS SETOF harness.local_desk_jobs
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_local timestamp := now() AT TIME ZONE 'Asia/Tbilisi';
  e record;
  j harness.local_desk_jobs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023'; END IF;
  -- While orders are off nothing is handed out, but a job whose worker stopped is still taken from it: whoever takes the desk
  -- back waits until none is running.
  IF harness.local_desk_orders_for() = 'off' AND NOT EXISTS (SELECT 1 FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now()) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));

  -- Jobs whose worker stopped.
  FOR e IN SELECT id, order_id FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now() ORDER BY order_id NULLS FIRST, id LOOP
    PERFORM 1 FROM harness.local_desk_orders WHERE id = e.order_id FOR UPDATE;
    UPDATE harness.local_desk_jobs
       SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, error = 'the worker stopped before finishing',
           finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END, lease_owner = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = e.id AND status = 'running' AND lease_until < now() RETURNING * INTO j;
    IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(j.id, 'broken'); END IF;
  END LOOP;
  IF harness.local_desk_orders_for() = 'off' THEN RETURN; END IF;

  -- Yesterday's ideas come too late, and nobody waits longer than two days for an order.
  UPDATE harness.local_desk_jobs SET status = 'failed', error = 'its day is over', finished_at = now() WHERE kind = 'local_ideas' AND status = 'queued' AND idea_day < v_local::date;
  FOR e IN SELECT id FROM harness.local_desk_orders WHERE state IN ('queued', 'running') AND created_at < now() - interval '48 hours' ORDER BY id FOR UPDATE LOOP
    PERFORM harness.local_desk_end(e.id, 'waited');
  END LOOP;

  IF harness.local_desk_shut() IS NOT NULL THEN RETURN; END IF;

  IF extract(hour FROM v_local) >= 7 AND 'moneyDrop' = ANY (p_games) THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) VALUES ('local_ideas', 'local-helper', 'moneyDrop', v_local::date) ON CONFLICT (idea_day) DO NOTHING;
  END IF;

  -- The order is taken before the job, as everywhere. An older server cancels the order alone: its jobs go here.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games)
     ORDER BY c.created_at LIMIT 20
  LOOP
    IF NOT harness.local_desk_goes_on(e.order_id) THEN CONTINUE; END IF;
    UPDATE harness.local_desk_jobs SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds), lease_seconds = p_lease_seconds,
           attempts = attempts + 1, started_at = now(), run_id = NULL
     WHERE id = e.id AND status = 'queued' RETURNING * INTO j;
    CONTINUE WHEN NOT FOUND;
    RETURN NEXT j;
    RETURN;
  END LOOP;
END $$;
CREATE OR REPLACE FUNCTION harness.local_desk_job_done(p_job uuid, p_token uuid, p_result jsonb) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  r harness.runs;
  q harness.local_desk_questions;
  b harness.local_desk_briefs;
  v_next text;
  v_input jsonb := '{}';
  v_right jsonb;
BEGIN
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN 'stale'; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = j.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this result'; END IF;
  UPDATE harness.local_desk_jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = NULL WHERE id = p_job;

  IF j.kind = 'local_ideas' THEN
    IF jsonb_array_length(p_result -> 'ideas') NOT BETWEEN 3 AND 5 THEN RAISE EXCEPTION 'a morning has 3 to 5 ideas'; END IF;
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new';
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan)
    SELECT 'new', j.idea_day, i ->> 'country', i ->> 'topic', i || jsonb_build_object('game', j.game) FROM jsonb_array_elements(p_result -> 'ideas') AS i;
    RETURN 'ok';
  END IF;

  SELECT * INTO b FROM harness.local_desk_briefs WHERE id = j.brief_id;
  IF j.kind = 'local_write' THEN
    WITH added AS (
      INSERT INTO harness.local_desk_questions (brief_id, order_id, country, game, difficulty, prompt, options, why_local, writer_run, writer_maker, writer_model)
      SELECT b.id, b.order_id, b.country, b.game, w ->> 'difficulty', w -> 'prompt',
             (SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'text', o -> 'text', 'is_correct', (o ->> 'is_correct')::boolean) ORDER BY n) FROM jsonb_array_elements(w -> 'options') WITH ORDINALITY AS x (o, n)),
             w ->> 'why_local', r.id, r.provider, r.model
        FROM jsonb_array_elements(p_result -> 'questions') WITH ORDINALITY AS y (w, nth) WHERE nth <= b.wanted
      ON CONFLICT DO NOTHING
      RETURNING id)
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id)
    SELECT 'local_check', 'local-checker', b.game, b.order_id, b.country, b.id, id FROM added;
    PERFORM harness.local_desk_settle(j.order_id);
    RETURN 'ok';
  END IF;

  SELECT * INTO q FROM harness.local_desk_questions WHERE id = j.question_id FOR UPDATE;
  IF j.kind IN ('local_check', 'local_prove', 'local_compare') THEN
    IF NOT (p_result ->> 'pass')::boolean THEN
      -- The words do not say it: another page is looked for, three times in all.
      IF j.kind = 'local_prove' AND q.checks < 3 THEN
        UPDATE harness.local_desk_questions SET proof = NULL, passage = NULL, updated_at = now() WHERE id = q.id;
        v_next := 'local_check'; v_input := jsonb_build_object('failed', p_result ->> 'note');
      ELSE
        UPDATE harness.local_desk_questions SET state = 'refused', refused_why = CASE j.kind WHEN 'local_prove' THEN 'page' ELSE coalesce(p_result ->> 'why', 'repeat') END,
               note = left(p_result ->> 'note', 600), updated_at = now() WHERE id = q.id;
      END IF;
    ELSIF j.kind = 'local_check' THEN
      UPDATE harness.local_desk_questions SET proof = p_result -> 'proof', passage = p_result ->> 'passage', checks = checks + 1, why_local = coalesce(p_result ->> 'why_local', why_local),
             checker_run = r.id, checker_maker = r.provider, checker_model = r.model, updated_at = now() WHERE id = q.id;
      IF (p_result -> 'proof') IS NULL THEN RAISE EXCEPTION 'a check passes only with its page'; END IF;
      v_next := 'local_prove';
    ELSIF j.kind = 'local_prove' THEN
      UPDATE harness.local_desk_questions SET prover_run = r.id, prover_maker = r.provider, prover_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_compare';
    ELSE
      UPDATE harness.local_desk_questions SET state = 'checked', compared = (p_result ->> 'compared')::integer, comparer_run = r.id, comparer_maker = r.provider, comparer_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_translate';
    END IF;
  ELSIF j.kind = 'local_translate' THEN
    -- The English and the right option are the checked ones; a translation only adds languages.
    UPDATE harness.local_desk_questions SET state = 'translated', translations = translations + 1,
           prompt = prompt || coalesce((SELECT jsonb_object_agg(l, t -> 'prompt') FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}'),
           options = (SELECT jsonb_agg(jsonb_set(o, '{text}', (o -> 'text') || coalesce((SELECT jsonb_object_agg(l, t -> 'options' -> (n::integer - 1)) FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}')) ORDER BY n)
                        FROM jsonb_array_elements(options) WITH ORDINALITY AS y (o, n)),
           translator_run = r.id, translator_maker = r.provider, translator_model = r.model, updated_at = now()
     WHERE id = q.id AND state = 'checked';
    v_next := 'local_read';
  ELSIF (p_result ->> 'pass')::boolean THEN
    UPDATE harness.local_desk_questions SET state = 'ready', reader_run = r.id, reader_maker = r.provider, reader_model = r.model, updated_at = now() WHERE id = q.id AND state = 'translated' RETURNING * INTO q;
    v_right := (SELECT o -> 'text' FROM jsonb_array_elements(q.options) AS o WHERE (o ->> 'is_correct')::boolean);
    INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, order_id, difficulty, all_passed, preview_en, preview_ka, proof, checks)
    SELECT q.game, q.country, q.id, q.order_id, q.difficulty, true, seen.en, seen.ka,
           jsonb_build_object('quote', concat_ws(E'\n', q.proof ->> 'heading', q.proof ->> 'quote'), 'sourceTitle', q.proof ->> 'title', 'sourceUrl', q.proof ->> 'url'),
           jsonb_build_array(
             jsonb_build_object('key', 'a', 'state', 'passed', 'detail', format('%s found our answer in these words alone', q.prover_model)),
             jsonb_build_object('key', 'b', 'state', 'passed', 'detail', format('%s wrote it, %s answered it alone', q.writer_model, q.checker_model)),
             jsonb_build_object('key', 'c', 'state', 'passed', 'detail', q.why_local),
             jsonb_build_object('key', 'd', 'state', 'passed', 'detail', format('held against %s questions', q.compared)),
             jsonb_build_object('key', 'e', 'state', 'passed', 'detail', 'is a guess'),
             jsonb_build_object('key', 'f', 'state', 'passed', 'detail', format('%s translated it, %s read it', q.translator_model, q.reader_model)))
      FROM (SELECT jsonb_object_agg(l, jsonb_build_object('heading', CASE l WHEN 'ka' THEN 'ფულის წვეთი' ELSE 'Money Drop' END, 'prompt', q.prompt ->> l,
                     'options', (SELECT jsonb_agg(o -> 'text' ->> l ORDER BY n) FROM jsonb_array_elements(q.options) WITH ORDINALITY AS x (o, n)), 'expected', v_right ->> l)) AS by_lang
              FROM unnest(ARRAY['en', 'ka']) AS l) AS p, LATERAL (SELECT p.by_lang -> 'en' AS en, p.by_lang -> 'ka' AS ka) AS seen;
  ELSIF q.translations < 3 THEN
    UPDATE harness.local_desk_questions SET state = 'checked', updated_at = now() WHERE id = q.id AND state = 'translated';
    v_next := 'local_translate'; v_input := jsonb_build_object('problems', p_result -> 'problems');
  ELSE
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'language', note = left(p_result ->> 'problems', 600), updated_at = now() WHERE id = q.id AND state = 'translated';
  END IF;

  IF v_next IS NOT NULL THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id, input)
    VALUES (v_next, CASE v_next WHEN 'local_translate' THEN 'local-helper' ELSE 'local-checker' END, j.game, j.order_id, j.country, j.brief_id, j.question_id, v_input);
  END IF;
  PERFORM harness.local_desk_settle(j.order_id);
  RETURN 'ok';
END $$;
DROP FUNCTION harness.local_ideas_begin(timestamptz), harness.local_ideas_missing(timestamptz), harness.local_ideas_counts(harness.local_desk_jobs), harness.local_ideas_by_country(), harness.local_idea_countries(date), harness.local_ideas_played(text);
DROP TABLE harness.local_idea_mornings;
DELETE FROM harness.policies WHERE key IN ('local_desk.ideas.by_country', 'local_desk.ideas.every_day', 'local_desk.per_night', 'local_desk.per_country_night');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390800';
  END IF;
END $$;
COMMIT;
