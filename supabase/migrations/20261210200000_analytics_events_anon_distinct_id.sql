-- Promote $identify's $anon_distinct_id to a plain column so Postgres can answer
-- time-bounded identifyLinks CTEs via a zero-heap-fetch Index-Only Scan (~15 ms cold
-- instead of 15-25 s of random heap reads across analytics.events).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '300s';

ALTER TABLE analytics.events
  ADD COLUMN IF NOT EXISTS anon_distinct_id text;

CREATE OR REPLACE FUNCTION analytics.fill_anon_distinct_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.event = '$identify' AND NEW.anon_distinct_id IS NULL THEN
    NEW.anon_distinct_id := NEW.props->>'$anon_distinct_id';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS analytics_events_fill_anon_distinct_id ON analytics.events;
CREATE TRIGGER analytics_events_fill_anon_distinct_id
  BEFORE INSERT ON analytics.events
  FOR EACH ROW
  WHEN (NEW.event = '$identify')
  EXECUTE FUNCTION analytics.fill_anon_distinct_id();

UPDATE analytics.events
   SET anon_distinct_id = props->>'$anon_distinct_id'
 WHERE event = '$identify'
   AND anon_distinct_id IS NULL
   AND (props->>'$anon_distinct_id') IS NOT NULL;
