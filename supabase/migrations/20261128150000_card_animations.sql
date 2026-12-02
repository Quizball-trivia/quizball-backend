-- Season 3 profile "Card animations": ball tricks for your full-body figure on your profile card, bought with coins, one picked
-- and switched on/off on the profile; everyone who opens your profile sees it. Additive.
--
-- 1. user_profile_loadouts: profile-wide cosmetics (not per game, unlike user_game_loadouts). card_animation = the
--    picked animation's item id (null = the free default "idle-bounce", which is not a product); card_animation_on =
--    the "Animate my card" switch (off until the player turns it on).
-- 2. The catalogue: 10 animations (store_products type 'cosmetic', metadata.game 'profile', slot 'card_animation') and
--    one bundle (25 % off the animations not owned yet, computed at purchase like the Quiz Match bundles). Prices are
--    the ECONOMY.md rarity bands: Common 1,500 · Rare 3,000 · Epic 5,000 · Legendary 8,000. The bundle's price_cents
--    is its full-set price at 25 % off (17,500 -> 13,125). Neutral names, no player or brand.
--
-- Seeded INACTIVE like the Quiz Match items: activate with them, once this backend is live and the Season 3 web ships:
--   UPDATE public.store_products SET is_active = true
--   WHERE slug IN (<the card_anim_* slugs above>) AND metadata->>'slot' = 'card_animation';
-- (Never by type: profile frames share type 'cosmetic' and game 'profile' and are activated by their own exact list.)
-- The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true. Deploy order: the backend with the tolerant
-- store readers (Quiz Match items, 3zq) and this one must be on every replica before activation, and stay the oldest
-- rollback target once anything was bought: today's production backend fails the store listing on an active game item
-- and the buyer's inventory on any owned one. The Quiz Match-items backend (before this change) skips these rows.
--
-- A slug that already exists is kept as it is only if it is the same product (type, metadata, price); any other row
-- under one of these slugs fails the migration instead of being silently adopted.
--
-- Rollback: supabase/rollback/20261128150000_card_animations_rollback.sql
CREATE TABLE IF NOT EXISTS public.user_profile_loadouts (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  card_animation text CHECK (char_length(card_animation) BETWEEN 1 AND 64),
  card_animation_on boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.user_profile_loadouts ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE card_animation_products (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO card_animation_products VALUES
      ('card_anim_nod', 'cosmetic', '{"en":"Drag-Back"}', '{"en":"Card animation for your profile"}', 1500, '{"game":"profile","slot":"card_animation","itemId":"nod","rarity":"common"}', 3001),
      ('card_anim_keepy_ups', 'cosmetic', '{"en":"Keepy-Ups"}', '{"en":"Card animation for your profile"}', 1500, '{"game":"profile","slot":"card_animation","itemId":"keepy-ups","rarity":"common"}', 3002),
      ('card_anim_big_wave', 'cosmetic', '{"en":"Step-Overs"}', '{"en":"Card animation for your profile"}', 1500, '{"game":"profile","slot":"card_animation","itemId":"big-wave","rarity":"common"}', 3003),
      ('card_anim_groove', 'cosmetic', '{"en":"Around the World"}', '{"en":"Card animation for your profile"}', 3000, '{"game":"profile","slot":"card_animation","itemId":"groove","rarity":"rare"}', 3004),
      ('card_anim_header_juggle', 'cosmetic', '{"en":"Header Juggle"}', '{"en":"Card animation for your profile"}', 3000, '{"game":"profile","slot":"card_animation","itemId":"header-juggle","rarity":"rare"}', 3005),
      ('card_anim_flex', 'cosmetic', '{"en":"Showboat"}', '{"en":"Card animation for your profile"}', 3000, '{"game":"profile","slot":"card_animation","itemId":"flex","rarity":"rare"}', 3006),
      ('card_anim_headphones', 'cosmetic', '{"en":"Neck Stall"}', '{"en":"Card animation for your profile"}', 5000, '{"game":"profile","slot":"card_animation","itemId":"headphones","rarity":"epic"}', 3007),
      ('card_anim_finger_spin', 'cosmetic', '{"en":"Finger Spin"}', '{"en":"Card animation for your profile"}', 5000, '{"game":"profile","slot":"card_animation","itemId":"finger-spin","rarity":"epic"}', 3008),
      ('card_anim_rainbow_flick', 'cosmetic', '{"en":"Rainbow Flick"}', '{"en":"Card animation for your profile"}', 8000, '{"game":"profile","slot":"card_animation","itemId":"rainbow-flick","rarity":"legendary"}', 3009),
      ('card_anim_somersault', 'cosmetic', '{"en":"Bicycle Kick"}', '{"en":"Card animation for your profile"}', 8000, '{"game":"profile","slot":"card_animation","itemId":"somersault","rarity":"legendary"}', 3010),
      ('card_anim_bundle_ball_skills', 'cosmetic_bundle', '{"en":"Ball Skills"}', '{"en":"4 card animations, 25% off the ones you don''t own yet"}', 13125, '{"game":"profile","bundleId":"ballSkills","slot":"card_animation","items":["card_anim_keepy_ups","card_anim_header_juggle","card_anim_finger_spin","card_anim_rainbow_flick"],"discountPercent":25}', 3101);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'coins', metadata, false, sort_order FROM card_animation_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM card_animation_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
