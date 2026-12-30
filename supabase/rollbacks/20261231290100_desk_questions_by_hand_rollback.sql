-- Undoes 20261231290100_desk_questions_by_hand.sql. The questions made by hand and their cards go for good, with what people
-- said of them and the note of who had which; the file they came from can bring them back. Run it before the rollbacks of 20261231290000, 20261231280100
-- and 20261231280000. An older backend runs without it: it shows these cards.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DELETE FROM harness.local_desk_served s USING harness.local_desk_questions q WHERE q.id = s.question_id AND q.by_hand IS NOT NULL;
DELETE FROM harness.local_desk_fact_flags WHERE game = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions WHERE by_hand IS NOT NULL);
DELETE FROM harness.local_desk_decisions WHERE game = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions WHERE by_hand IS NOT NULL);
DELETE FROM harness.content_marks WHERE game = 'local-moneyDrop' AND item_id IN (SELECT id::text FROM harness.local_desk_questions WHERE by_hand IS NOT NULL);
DELETE FROM harness.home_item_checks WHERE challenge_type = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions WHERE by_hand IS NOT NULL);
DELETE FROM harness.local_desk_cards WHERE by_hand;
DELETE FROM harness.local_desk_questions WHERE by_hand IS NOT NULL;
ALTER TABLE harness.local_desk_cards DROP CONSTRAINT local_desk_cards_one_origin, DROP COLUMN by_hand;
ALTER TABLE harness.local_desk_questions
  DROP CONSTRAINT local_desk_questions_by_hand_ready,
  DROP CONSTRAINT local_desk_questions_origin,
  DROP CONSTRAINT local_desk_questions_ready,
  DROP CONSTRAINT local_desk_questions_checked,
  ADD CONSTRAINT local_desk_questions_checked CHECK (state NOT IN ('checked', 'translated', 'ready') OR (checker_maker IS NOT NULL AND prover_maker IS NOT NULL AND comparer_maker IS NOT NULL AND proof IS NOT NULL AND compared IS NOT NULL)),
  ADD CONSTRAINT local_desk_questions_ready CHECK (state <> 'ready' OR (translator_maker IS NOT NULL AND reader_run IS NOT NULL AND reader_maker IS NOT NULL AND harness.local_desk_whole(prompt, options))),
  ALTER COLUMN brief_id SET NOT NULL,
  ALTER COLUMN order_id SET NOT NULL,
  ALTER COLUMN writer_run SET NOT NULL,
  DROP COLUMN by_hand;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231290100';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
