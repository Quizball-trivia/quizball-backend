-- Toxic Cards, trimmed (owner 2026-12-26): 12 of the 17 celebrations for a game's other moments are dropped. The pack is
-- now 17 celebrations and 29 emotes in 21 items (139,000 coins one by one); its price stays.
--
-- The dropped products are only taken off sale: receipts and inventories point at them. The game no longer plays them.
-- Rollback: supabase/rollbacks/20261226240200_toxic_cards_trim_rollback.sql
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  gone text[] := ARRAY[
    'toxic_moment_pramexit', 'toxic_moment_moneyrain', 'toxic_moment_emptypockets', 'toxic_moment_hammertime',
    'toxic_moment_benchdance', 'toxic_moment_alarmclock', 'toxic_moment_trophytease', 'toxic_moment_podiumkick',
    'toxic_moment_slowclap', 'toxic_moment_duncecap', 'toxic_moment_caught', 'toxic_moment_spraypaint'];
  packed int;
BEGIN
  UPDATE public.store_products SET is_active = false WHERE slug = ANY(gone);

  UPDATE public.store_products
  SET metadata = jsonb_set(metadata, '{contents}', (
        SELECT jsonb_agg(line ORDER BY at)
        FROM jsonb_array_elements(metadata->'contents') WITH ORDINALITY AS c(line, at)
        WHERE NOT (line->>'slug' = ANY(gone)))),
      -- ("29 celebrations ... and 29 emotes": the celebrations are the first number in every language.)
      description = (SELECT jsonb_object_agg(key, regexp_replace(value, '29', '17')) FROM jsonb_each_text(description))
  WHERE slug = 's3_toxic_cards' AND jsonb_array_length(metadata->'contents') = 33;

  SELECT jsonb_array_length(metadata->'contents') INTO packed FROM public.store_products WHERE slug = 's3_toxic_cards';
  IF packed IS DISTINCT FROM 21 THEN
    RAISE EXCEPTION 'The Toxic Cards pack has % items, not 21', packed;
  END IF;

  -- Whoever had equipped one: nothing chosen, what he owns for that moment takes turns.
  DELETE FROM public.user_moment_celebrations WHERE 'toxic_moment_' || item_id = ANY(gone);
END $$;
