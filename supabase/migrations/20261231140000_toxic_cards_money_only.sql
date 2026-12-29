-- Toxic Cards are sold for money only (owner 2026-12-30): its 17 celebrations and 4 emote sets come with the pack, never
-- one by one for coins. `buyVia` names the one product that sells them, as for the Season Set's ball. Their prices stay as
-- they are: nothing charges them. The 12 dropped celebrations are marked too, so none of them can come back for coins.
--
-- Servers from before this release ignore the mark (they do not know the value), so it is safe before the deploy.
-- Rollback: supabase/rollbacks/20261231140000_toxic_cards_money_only_rollback.sql
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marked int;
BEGIN
  UPDATE public.store_products SET metadata = metadata || '{"buyVia":"toxic_cards"}'::jsonb
  WHERE type = 'cosmetic' AND metadata->>'pack' = 'toxic_cards' AND metadata->>'buyVia' IS DISTINCT FROM 'toxic_cards';

  SELECT count(*) INTO marked
  FROM public.store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line
  JOIN public.store_products p ON p.slug = line->>'slug' AND p.metadata->>'buyVia' = 'toxic_cards'
  WHERE pack.slug = 's3_toxic_cards';
  IF marked <> 21 THEN
    RAISE EXCEPTION '% of the 21 Toxic Cards are money only', marked;
  END IF;
END $$;
