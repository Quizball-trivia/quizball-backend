-- Empties what was typed (partner Countdown) on every closed round. While servers of two versions run side by side, an
-- older one can close a round that a newer one wrote and keep the list. Run once about an hour after the release, and
-- again after a rollback. At most 500 plays each time, and a play that is being written is left: repeat until the count
-- "left" at the end is 0 ("UPDATE 0" alone can mean that the last plays were locked).
--
--   dry:  psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "BEGIN" -c "SET LOCAL statement_timeout = '60s'" \
--           -f scripts/release/partner-countdown-forget-typed.sql -c "ROLLBACK"
--   real: the same with -c "COMMIT"
UPDATE public.partner_daily_plays AS p
SET item_states = (
  SELECT jsonb_agg(CASE WHEN jsonb_typeof(s) = 'object' AND (p.state <> 'playing' OR s @> '{"resolved": true}') THEN s - ARRAY['refused', 'hits', 'hidden'] ELSE s END ORDER BY n)
  FROM jsonb_array_elements(p.item_states) WITH ORDINALITY AS x(s, n)
)
WHERE p.play_id IN (
  SELECT play_id FROM public.partner_daily_plays
  WHERE game_id = 'countdown' AND jsonb_path_exists(item_states, CASE WHEN state = 'playing'
    THEN '$[*] ? (@.resolved == true && (exists(@.refused) || exists(@.hits) || exists(@.hidden)))'
    ELSE '$[*] ? (exists(@.refused) || exists(@.hits) || exists(@.hidden))' END::jsonpath)
  ORDER BY play_id LIMIT 500 FOR UPDATE SKIP LOCKED
);
SELECT count(*)::int AS "left" FROM public.partner_daily_plays
WHERE game_id = 'countdown' AND jsonb_path_exists(item_states, CASE WHEN state = 'playing'
  THEN '$[*] ? (@.resolved == true && (exists(@.refused) || exists(@.hits) || exists(@.hidden)))'
  ELSE '$[*] ? (exists(@.refused) || exists(@.hits) || exists(@.hidden))' END::jsonpath);
