-- A play that a block cancels closes no round, so what was typed in it (partner Countdown) is dropped here.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.partner_daily_plays_follow_cancel() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.partner_daily_plays
  SET state = 'cancelled', end_cause = 'blocked', ended_at = clock_timestamp(), updated_at = clock_timestamp(),
      item_states = coalesce((
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(s) = 'object' THEN s - ARRAY['refused', 'hits', 'hidden'] ELSE s END ORDER BY n)
        FROM jsonb_array_elements(item_states) WITH ORDINALITY AS x(s, n)
      ), item_states)
  WHERE play_id = NEW.id AND state = 'playing';
  RETURN NULL;
END;
$$;
