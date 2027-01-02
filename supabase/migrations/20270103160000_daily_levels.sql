INSERT INTO harness.policies (key, value, note) VALUES
  ('labels.stat_sniper', 'false', 'Learn Closest Wins levels from finished member attempts. Use changes from the next UTC day.'),
  ('labels.missing_xi', 'false', 'Learn Missing XI levels from finished member attempts. Use changes from the next UTC day.')
ON CONFLICT (key) DO NOTHING;

-- Only the two daily draws project these fields. Other games still read questions.difficulty.
ALTER TABLE public.questions
  ADD COLUMN daily_level text CHECK (daily_level IN ('easy','medium','hard')),
  ADD COLUMN daily_previous text CHECK (daily_previous IN ('easy','medium','hard')),
  ADD COLUMN daily_from date,
  ADD COLUMN daily_written timestamptz,
  ADD COLUMN daily_source timestamptz;

-- Keep today's paper stable. A switch-off cancels tomorrow's correction for the whole game.
-- The real bank value was never overwritten. A later editorial change always wins.
CREATE FUNCTION harness.restore_daily_levels() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date := (now() AT TIME ZONE 'UTC')::date;
  kind text := split_part(OLD.key, '.', 2);
BEGIN
  UPDATE public.questions SET
    daily_previous = CASE WHEN daily_from > today THEN daily_previous ELSE daily_level END,
    daily_level = NULL, daily_from = today + 1, daily_written = now()
  WHERE type = kind AND daily_written = updated_at AND daily_level IS NOT NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER restore_daily_levels AFTER UPDATE OF value ON harness.policies
  FOR EACH ROW WHEN (OLD.key IN ('labels.stat_sniper','labels.missing_xi') AND OLD.value = 'true'::jsonb AND NEW.value <> 'true'::jsonb)
  EXECUTE FUNCTION harness.restore_daily_levels();

-- The lightweight candidate query does not join payloads. Invalidate stale
-- levels on the editing path, so both draws see the same version.
CREATE FUNCTION harness.invalidate_daily_level() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.questions SET daily_written = NULL, daily_level = NULL, daily_previous = NULL,
    daily_from = NULL, daily_source = NULL
  WHERE id = NEW.question_id AND daily_written IS NOT NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER invalidate_daily_level AFTER UPDATE OF payload ON public.question_payloads
  FOR EACH ROW WHEN (OLD.payload IS DISTINCT FROM NEW.payload)
  EXECUTE FUNCTION harness.invalidate_daily_level();
