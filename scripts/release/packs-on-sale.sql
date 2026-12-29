-- Puts the Fan Kit and the Toxic Cards on sale (its 56 shirts already are; checked here), and takes the Starter Kit and the Season Set off.
-- Run it only when every server of the release before is gone (they drain for up to 30 minutes), and the website that shows
-- the packs is live. The Toxic Cards are sold as the pack only, never one by one for coins (owner 2026-12-30). To take them off sale again: scripts/release/packs-off-sale.sql.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $$
DECLARE
  lines int;
  sold int;
  shirts text[] := ARRAY['avatar_jersey_barcelona_retro', 'avatar_jersey_real_retro', 'avatar_jersey_man_united_retro', 'avatar_jersey_arsenal_current', 'avatar_jersey_liverpool_retro', 'avatar_jersey_chelsea_retro', 'avatar_jersey_boca_juniors_retro', 'avatar_jersey_man_city_retro', 'avatar_jersey_river_plate_retro', 'avatar_jersey_galatasaray_retro', 'avatar_jersey_bayern_retro', 'avatar_jersey_milan_retro', 'avatar_jersey_fenerbahce_retro', 'avatar_jersey_psg', 'avatar_jersey_tottenham_retro', 'avatar_jersey_flamengo', 'avatar_jersey_flamengo_retro', 'avatar_jersey_besiktas', 'avatar_jersey_besiktas_retro', 'avatar_jersey_aston_villa', 'avatar_jersey_aston_villa_retro', 'avatar_jersey_corinthians', 'avatar_jersey_corinthians_retro', 'avatar_jersey_atletico_madrid_retro', 'avatar_jersey_juventus_retro', 'avatar_jersey_inter_retro', 'avatar_jersey_roma_retro', 'avatar_jersey_napoli_retro', 'avatar_jersey_betis', 'avatar_jersey_athletic', 'avatar_jersey_athletic_retro', 'avatar_jersey_georgia', 'avatar_jersey_georgia_90s', 'avatar_jersey_argentina', 'avatar_jersey_brazil', 'avatar_jersey_spain_retro', 'avatar_jersey_turkey', 'avatar_jersey_turkey_retro', 'avatar_jersey_usa', 'avatar_jersey_usa_retro', 'avatar_jersey_england_retro', 'avatar_jersey_scotland', 'avatar_jersey_scotland_retro', 'avatar_jersey_wales', 'avatar_jersey_northern_ireland', 'avatar_jersey_india', 'avatar_jersey_colombia', 'avatar_jersey_colombia_retro', 'avatar_jersey_mexico_retro', 'avatar_jersey_chile', 'avatar_jersey_greece', 'avatar_jersey_greece_retro', 'avatar_jersey_peru', 'avatar_jersey_peru_retro', 'avatar_jersey_germany', 'avatar_jersey_portugal_retro'];
BEGIN
  SELECT jsonb_array_length(metadata->'contents') INTO lines FROM public.store_products WHERE slug = 's3_toxic_cards';
  IF lines IS DISTINCT FROM 21 THEN RAISE EXCEPTION 'The Toxic Cards pack has % items, not 21', lines; END IF;

  -- Sold for money inside the pack only: a server of this release never sells them for coins, so they need the mark it reads.
  SELECT count(*) INTO sold
  FROM public.store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line
  JOIN public.store_products p ON p.slug = line->>'slug' AND p.metadata->>'buyVia' = 'toxic_cards'
  WHERE pack.slug = 's3_toxic_cards';
  IF sold <> 21 THEN RAISE EXCEPTION '% of the 21 Toxic Cards are money only: migration 20261231140000 has to run first', sold; END IF;

  UPDATE public.store_products p SET is_active = true
  FROM public.store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line
  WHERE pack.slug = 's3_toxic_cards' AND p.slug = line->>'slug';
  UPDATE public.store_products SET is_active = true WHERE slug IN ('s3_fan_kit', 's3_toxic_cards') OR slug = ANY(shirts);
  UPDATE public.store_products SET is_active = false WHERE slug IN ('s3_starter_kit', 's3_season_set');

  SELECT count(*) INTO sold FROM public.store_products WHERE is_active AND (slug IN ('s3_fan_kit', 's3_toxic_cards') OR metadata->>'pack' = 'toxic_cards');
  IF sold <> 23 THEN RAISE EXCEPTION '% products on sale, not 23', sold; END IF;
  SELECT count(*) INTO sold FROM public.store_products WHERE is_active AND slug = ANY(shirts);
  IF sold <> 56 THEN RAISE EXCEPTION '% shirts on sale, not 56', sold; END IF;
END $$;
COMMIT;
