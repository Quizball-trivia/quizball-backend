-- Whether a run of a country's day counts for the season cup (local-content.game.<game>.cup) is said once for a whole season, and the
-- cup is added up only when the season is over. So a word that is changed once a country's day has opened holds from the next season
-- on: the season of the last opened day keeps the word it was played under, in local-content.game.<game>.cup.until.
-- Taking the word away still switches the game off at once. Read by season-awards.sources.ts.
-- Locks: harness.policies SHARE ROW EXCLUSIVE for the moment it takes to write the trigger down.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION harness.cup_word_of_a_season() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  played integer;
BEGIN
  IF OLD.value NOT IN ('"counts"', '"apart"') OR (TG_OP = 'UPDATE' AND NEW.key = OLD.key AND NEW.value = OLD.value) THEN RETURN NULL; END IF;
  -- Season n is what is played after the reset with the number n - 1.
  SELECT b.season_number + 1 INTO played
    FROM (SELECT max(day) AS last FROM public.daily_country_days
           WHERE game = split_part(OLD.key, '.', 3) AND day <= (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) d
    JOIN public.ranked_reset_batches b ON b.season_number IS NOT NULL AND (b.started_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date <= d.last
   ORDER BY b.started_at DESC LIMIT 1;
  IF played IS NOT NULL THEN
    INSERT INTO harness.policies AS p (key, value, note)
    VALUES (OLD.key || '.until', jsonb_build_object(played::text, OLD.value), 'Written by the database: the word each season up to this one was played under, before it was changed. Not to be edited')
    -- The first change of a season says what it was played under; a later one does not.
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value || p.value, updated_at = now();
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS cup_word_of_a_season ON harness.policies;
CREATE TRIGGER cup_word_of_a_season AFTER UPDATE OR DELETE ON harness.policies
  FOR EACH ROW WHEN (OLD.key LIKE 'local-content.game.%.cup') EXECUTE FUNCTION harness.cup_word_of_a_season();
