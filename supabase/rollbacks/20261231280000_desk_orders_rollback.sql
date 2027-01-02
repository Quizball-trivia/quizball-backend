-- Undoes 20261231280000_desk_orders.sql. Everything made for orders goes: questions, their cards, what people said of them, the morning's ideas. Take
-- local_desk.orders_on off first, then put the older server and worker up; run the rollbacks of 20261231290000 and
-- 20261231280100 before this one. Only here is forgotten who had which question. The orders stay, and which of them are of the
-- trial is written down in harness.desk_trial_orders before the columns that tell go.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP FUNCTION IF EXISTS harness.claim_local_desk_job(text, integer, text[]), harness.start_local_desk_run(uuid, uuid, text, text, text, text, text, text),
  harness.local_desk_job_done(uuid, uuid, jsonb), harness.local_desk_job_back(uuid, uuid, text, text, timestamptz, jsonb), harness.local_desk_gave_up(uuid, text),
  harness.local_desk_place(uuid, text, jsonb), harness.local_desk_press(uuid, uuid), harness.local_desk_give_up_press(uuid, uuid), harness.local_desk_shut(), harness.local_desk_goes_on(uuid), harness.local_desk_end(uuid, text), harness.local_desk_asked(text, text, integer),
  harness.local_desk_settle(uuid), harness.local_desk_next_round(uuid, integer), harness.local_desk_cancel(uuid), harness.local_desk_orders_for();
-- What people said of the trial's questions goes with them, and of nothing else.
DELETE FROM harness.local_desk_fact_flags WHERE game = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions);
DELETE FROM harness.local_desk_decisions WHERE game = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions);
DELETE FROM harness.content_marks WHERE game = 'local-moneyDrop' AND item_id IN (SELECT id::text FROM harness.local_desk_questions);
DELETE FROM harness.home_item_checks WHERE challenge_type = 'moneyDrop' AND question_id IN (SELECT id FROM harness.local_desk_questions);

DROP TABLE IF EXISTS harness.local_desk_served;
DROP TABLE harness.local_desk_jobs, harness.local_desk_questions, harness.local_desk_briefs, harness.local_desk_void_presses;
DROP FUNCTION harness.local_desk_whole(jsonb, jsonb);

CREATE TABLE IF NOT EXISTS harness.desk_trial_orders (order_id uuid PRIMARY KEY, taken_back_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE harness.desk_trial_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.desk_trial_orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.desk_trial_orders TO service_role;
INSERT INTO harness.desk_trial_orders (order_id) SELECT id FROM harness.local_desk_orders WHERE request_key IS NOT NULL OR idea_id IS NOT NULL ON CONFLICT DO NOTHING;

DELETE FROM harness.local_desk_cards WHERE order_id IS NOT NULL;
ALTER TABLE harness.local_desk_cards DROP COLUMN order_id;

DROP INDEX harness.idx_local_desk_ideas_new;
DELETE FROM harness.local_desk_ideas WHERE day IS NOT NULL OR editor_id IS NULL OR status IN ('new', 'declined', 'expired');
ALTER TABLE harness.local_desk_ideas
  DROP CONSTRAINT local_desk_ideas_of_the_agent,
  DROP CONSTRAINT local_desk_ideas_status_check,
  ADD CONSTRAINT local_desk_ideas_status_check CHECK (status IN ('no_seat', 'planned', 'ordered', 'cancelled')),
  DROP COLUMN day, DROP COLUMN country, DROP COLUMN decided_at, DROP COLUMN decline_reason,
  ALTER COLUMN editor_id SET NOT NULL,
  ALTER COLUMN editor_name SET NOT NULL;

-- The rules go before the rows are touched: an order from before the migration keeps none of them.
ALTER TABLE harness.local_desk_orders
  DROP CONSTRAINT local_desk_orders_has_maker,
  DROP CONSTRAINT local_desk_orders_from_a_press,
  DROP CONSTRAINT local_desk_orders_country,
  DROP CONSTRAINT local_desk_orders_state_check;
UPDATE harness.local_desk_orders SET state = 'cancelled', cancelled_at = coalesce(cancelled_at, now()) WHERE state IN ('queued', 'running', 'failed');
ALTER TABLE harness.local_desk_orders
  ADD CONSTRAINT local_desk_orders_state_check CHECK (state IN ('queued', 'running', 'done', 'cancelled')),
  DROP COLUMN request_key, DROP COLUMN idea_id, DROP COLUMN note, DROP COLUMN built_count, DROP COLUMN started_at, DROP COLUMN finished_at, DROP COLUMN ended_by;

-- Their runs stay in the books, so the agents do too.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('local-helper', 'local-checker');
DELETE FROM harness.policies WHERE key = 'local_desk.idea_countries';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231280000';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
