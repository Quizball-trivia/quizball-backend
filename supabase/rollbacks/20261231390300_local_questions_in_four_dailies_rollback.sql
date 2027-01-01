-- Undoes 20261231390300_local_questions_in_four_dailies.sql, before the rollback of 20261231390200. A server that still asks
-- goes on without: the world's set. Who had which question of the bank is told by the daily's own history too.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE
  v_job bigint;
BEGIN
  SELECT jobid INTO v_job FROM cron.job WHERE jobname = 'prune-daily-challenge-served-questions';
  IF v_job IS NOT NULL THEN PERFORM cron.unschedule(v_job); END IF;
END $$;
SELECT cron.schedule('prune-daily-challenge-served-questions', '20 2 * * *', $$DELETE FROM daily_challenge_served_questions WHERE served_at < NOW() - INTERVAL '60 days'$$);
DROP FUNCTION harness.forget_old_dailies();
DELETE FROM harness.policies WHERE key = 'dailies.forgotten_to';
-- The shelf stands alone again, with the words it always had. One that was taken out, deleted or corrected in the bank since is
-- not dealt from there again: its card goes.
UPDATE harness.local_desk_cards c SET out_at = coalesce(c.out_at, now()) FROM harness.local_desk_questions d
 WHERE d.id = c.question_id AND d.bank_question_id IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = d.id AND q.status = 'published' AND q.prompt = d.prompt AND p.payload -> 'options' = d.options);
UPDATE harness.local_desk_questions SET bank_question_id = NULL WHERE bank_question_id IS NOT NULL;
DELETE FROM public.daily_home_items WHERE question_id IN (SELECT q.id FROM public.questions q JOIN harness.local_desk_questions d ON d.id = q.id WHERE q.visibility = 'local');
-- In the bank they are archived, every word somebody corrected there with them. (Put in again, the shelf's own are dealt.)
UPDATE public.questions q SET status = 'archived' FROM harness.local_desk_questions d WHERE d.id = q.id AND q.visibility = 'local' AND q.status <> 'archived';
CREATE OR REPLACE FUNCTION harness.local_desk_question_stays_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM harness.local_desk_questions d WHERE d.id = NEW.id) THEN
    RAISE EXCEPTION 'Question % is one of the local desk and stays out of the question bank', NEW.id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP FUNCTION harness.local_shelf_joins();
DROP FUNCTION harness.local_draw(uuid, text, uuid[], boolean), harness.local_took(uuid, text, uuid[]), harness.local_plays(uuid, text, uuid, text), harness.local_version(jsonb, jsonb), harness.local_places(text);
DELETE FROM harness.local_desk_served s WHERE NOT EXISTS (SELECT 1 FROM harness.local_desk_questions q WHERE q.id = s.question_id);
ALTER TABLE harness.local_desk_served
  DROP COLUMN game,
  ADD CONSTRAINT local_desk_served_question_id_fkey FOREIGN KEY (question_id) REFERENCES harness.local_desk_questions (id);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390300';
  END IF;
END $$;
COMMIT;
