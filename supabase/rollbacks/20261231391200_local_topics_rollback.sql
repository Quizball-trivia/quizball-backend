-- Undoes 20261231391200_local_topics.sql.
--
-- FIRST THE SERVERS, THEN THIS FILE: THE BACKEND THAT CAME WITH THE MIGRATION READS harness.local_topics EVEN WHILE TOPICS ARE SWITCHED
-- OFF. RUN IT ONLY WHEN EVERY NEWER DEPLOYMENT IS "REMOVED" ON RAILWAY. NOTHING HERE CAN CHECK THAT.
--
-- IT REFUSES WHILE A TOPIC IS BEING FILLED: nobody would open it. Stop it on the Local page first. Topics that are open stay open: they are
-- ordinary categories of one country. The list and its number questions go; keep the private file they were loaded from.
BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE harness.local_topics IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.local_topics WHERE state = 'filling') THEN RAISE EXCEPTION 'a Kick Off topic is being filled: stop it first'; END IF;
END $$;
DELETE FROM harness.local_desk_ideas WHERE kind = 'topic';
ALTER TABLE harness.local_desk_ideas DROP CONSTRAINT local_desk_ideas_kind_check, ADD CONSTRAINT local_desk_ideas_kind_check CHECK (kind IN ('questions', 'campaign'));
DROP FUNCTION harness.local_topics_on();
DROP TABLE harness.local_topic_numbers, harness.local_topics;
DELETE FROM harness.policies WHERE key IN ('local_desk.ideas.topics', 'local_topics.at_once', 'local_topics.numbers', 'local_topics.numbers_per_day', 'content_check.zone_match.written_per_round');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231391200';
  END IF;
END $$;
COMMIT;
