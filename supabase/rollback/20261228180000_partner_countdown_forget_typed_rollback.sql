-- The function as it was (20261006110000_partner_dailies.sql).
CREATE OR REPLACE FUNCTION public.partner_daily_plays_follow_cancel() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.partner_daily_plays
  SET state = 'cancelled', end_cause = 'blocked', ended_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE play_id = NEW.id AND state = 'playing';
  RETURN NULL;
END;
$$;
-- The older code never empties the typed list: closed rounds are emptied here (what is open now: scripts/release/partner-countdown-forget-typed.sql, an hour later).
UPDATE public.partner_daily_plays AS p
SET item_states = (SELECT jsonb_agg(CASE WHEN jsonb_typeof(s) = 'object' AND (p.state <> 'playing' OR s @> '{"resolved": true}') THEN s - ARRAY['refused', 'hits', 'hidden'] ELSE s END ORDER BY n) FROM jsonb_array_elements(p.item_states) WITH ORDINALITY AS x(s, n))
WHERE game_id = 'countdown' AND jsonb_path_exists(item_states, '$[*] ? (exists(@.refused) || exists(@.hits) || exists(@.hidden))');
