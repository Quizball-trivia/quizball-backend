-- Season 3 real-money catalogue, Lineup A (owner 2026-12-01, docs/season3/REAL-MONEY-OFFERS-RESEARCH.md §4), seeded
-- INACTIVE (own file: only store_products rows). USD cents; price_cents is the standard price, metadata.reducedPriceCents
-- the reduced one (lower-income countries, chosen by the card's country: src/modules/store/price-tier.ts).
--   Starter Kit  $1.99 / $0.99   5,000 coins + a Rare ball the buyer picks from 3 + Kickabout (Starter frame)
--                                once per account                                       store value  8,600
--   Coins        $4.99 / $2.99   8,500        $9.99 / $5.99  18,000        $19.99 / $11.99  38,000
--   Season Set   $7.99 / $4.49   3,000 coins + Gold Final '06 (Legendary ball) + To the Sky (Epic celebration)
--                                once per account per season                            store value 16,000
-- The Season Set's lead item stands in for the season's Premium item (15,000), which does not exist yet: swap it in
-- (and this row's contents) when the season drop is built. No helplines and no first-purchase bonus in anything sold
-- for money. A bundle cosmetic the buyer owns is paid as coins at 75% of its store price (shown before paying).
-- Bundles (type chest) list only cosmetics; contents and choice options must exist as cosmetic products when quoted.
-- Activate only once every backend replica runs this code AND the Stripe webhook endpoint is subscribed to
-- checkout.session.completed / .expired / .async_payment_succeeded / .async_payment_failed, charge.refunded,
-- charge.refund.updated, charge.dispute.created, charge.dispute.closed:
--   UPDATE public.store_products SET is_active = true
--   WHERE slug IN ('s3_starter_kit', 's3_coins_8500', 's3_coins_18000', 's3_coins_38000', 's3_season_set');
-- The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true (and then hides the legacy coin packs), and
-- sells nothing for money unless REAL_MONEY_ENABLED=true.
--
-- Rollback: supabase/rollback/20261129120050_store_coin_packs_chests_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE s3_real_money_products (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO s3_real_money_products VALUES
      ('s3_starter_kit', 'chest', '{"en":"Starter Kit"}', '{"en":"5,000 coins, a Rare ball you pick from 3 and a Starter frame"}', 199,
        '{"season":3,"chestId":"starter_kit","coins":5000,"reducedPriceCents":99,"limit":"account","contents":[{"slug":"profile_frame_kickabout","quantity":1}],"choice":{"options":["zm_ball_aztec86","zm_ball_tricolour98","zm_ball_waves22"]}}', 1001),
      ('s3_coins_8500', 'coin_pack', '{"en":"8,500 Coins"}', '{"en":"8,500 coins"}', 499, '{"season":3,"coins":8500,"reducedPriceCents":299}', 1002),
      ('s3_coins_18000', 'coin_pack', '{"en":"18,000 Coins"}', '{"en":"18,000 coins"}', 999, '{"season":3,"coins":18000,"reducedPriceCents":599}', 1003),
      ('s3_coins_38000', 'coin_pack', '{"en":"38,000 Coins"}', '{"en":"38,000 coins"}', 1999, '{"season":3,"coins":38000,"reducedPriceCents":1199}', 1004),
      ('s3_season_set', 'chest', '{"en":"Season Set"}', '{"en":"3,000 coins, a Legendary ball and an Epic celebration"}', 799,
        '{"season":3,"chestId":"season_set","coins":3000,"reducedPriceCents":449,"limit":"season","contents":[{"slug":"zm_ball_goldfinal06","quantity":1},{"slug":"zm_cel_sky","quantity":1}]}', 1101);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'usd', metadata, false, sort_order FROM s3_real_money_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM s3_real_money_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR p.currency <> 'usd' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
