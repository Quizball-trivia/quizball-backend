-- Quiz Match items: loadouts, spends, grant markers and the catalogue seeded INACTIVE (header, slugs and the
-- activation UPDATE: 20261127200001_zone_match_items.sql).
-- Rollback: supabase/rollback/20261127200001_zone_match_items_rollback.sql
CREATE TABLE IF NOT EXISTS public.user_game_loadouts (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game text NOT NULL CHECK (game IN ('zone_match')),
  celebration text CHECK (char_length(celebration) BETWEEN 1 AND 64),
  ball text CHECK (char_length(ball) BETWEEN 1 AND 64),
  tifo text CHECK (char_length(tifo) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game)
);
ALTER TABLE public.user_game_loadouts ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.zone_item_spends (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid NOT NULL REFERENCES public.room_matches(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  product_id uuid NOT NULL REFERENCES public.store_products(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  restored_at timestamptz,
  CONSTRAINT zone_item_spends_command_unique UNIQUE (match_id, user_id, command_id)
);
-- The restore on a cancelled match reads only a match's unrestored spends.
CREATE INDEX IF NOT EXISTS idx_zone_item_spends_unrestored
  ON public.zone_item_spends (match_id)
  WHERE restored_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_zone_item_spends_user
  ON public.zone_item_spends (user_id, created_at DESC);
ALTER TABLE public.zone_item_spends ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.user_item_grants (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  grant_key text NOT NULL CHECK (char_length(grant_key) BETWEEN 1 AND 64),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, grant_key)
);
ALTER TABLE public.user_item_grants ENABLE ROW LEVEL SECURITY;

INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
VALUES
  ('zm_helpline_fifty', 'helpline', '{"en":"50/50"}', '{"en":"Two wrong answers disappear"}', 250, 'coins', '{"game":"zone_match","helplineId":"fifty"}', false, 2000),
  ('zm_helpline_fans', 'helpline', '{"en":"Ask the Fans"}', '{"en":"See how the fans answered this question"}', 200, 'coins', '{"game":"zone_match","helplineId":"fans"}', false, 2001),
  ('zm_helpline_freeze', 'helpline', '{"en":"Freeze Frame"}', '{"en":"Your timer stops for 5 seconds"}', 200, 'coins', '{"game":"zone_match","helplineId":"freeze"}', false, 2002),
  ('zm_helpline_second', 'helpline', '{"en":"Second Ball"}', '{"en":"Answer wrong? You get one more try"}', 300, 'coins', '{"game":"zone_match","helplineId":"second"}', false, 2003),
  ('zm_helpline_swap', 'helpline', '{"en":"Swap Question"}', '{"en":"A new question, for both of you"}', 200, 'coins', '{"game":"zone_match","helplineId":"swap"}', false, 2004),
  ('zm_helpline_noise', 'helpline', '{"en":"Crowd Noise"}', '{"en":"Your opponent''s answers shake for 3 seconds"}', 250, 'coins', '{"game":"zone_match","helplineId":"noise"}', false, 2005),
  ('zm_helpline_shuffle', 'helpline', '{"en":"Shuffle Press"}', '{"en":"Your opponent''s answers swap places"}', 250, 'coins', '{"game":"zone_match","helplineId":"shuffle"}', false, 2006),
  ('zm_helpline_fog', 'helpline', '{"en":"Fog"}', '{"en":"Your opponent''s answers are fogged until they swipe them clear"}', 250, 'coins', '{"game":"zone_match","helplineId":"fog"}', false, 2007),
  ('zm_pack_starter', 'helpline_pack', '{"en":"Starter Pack"}', '{"en":"One of each"}', 1500, 'coins', '{"game":"zone_match","packId":"starter","contents":{"fifty":1,"fans":1,"freeze":1,"second":1,"swap":1,"noise":1,"shuffle":1,"fog":1}}', false, 2100),
  ('zm_pack_matchday', 'helpline_pack', '{"en":"Matchday Pack"}', '{"en":"Two of each"}', 2700, 'coins', '{"game":"zone_match","packId":"matchday","contents":{"fifty":2,"fans":2,"freeze":2,"second":2,"swap":2,"noise":2,"shuffle":2,"fog":2}}', false, 2101),
  ('zm_pack_mind_games', 'helpline_pack', '{"en":"Mind Games"}', '{"en":"Get in their head"}', 1800, 'coins', '{"game":"zone_match","packId":"mind-games","contents":{"noise":3,"shuffle":3,"fog":3}}', false, 2102),
  ('zm_pack_safe_hands', 'helpline_pack', '{"en":"Safe Hands"}', '{"en":"Never get caught out"}', 1500, 'coins', '{"game":"zone_match","packId":"safe-hands","contents":{"fifty":2,"fans":2,"freeze":2,"second":2}}', false, 2103),
  ('zm_cel_heart', 'cosmetic', '{"en":"Heart Hands"}', '{"en":"Goal celebration for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"heart","rarity":"common"}', false, 2200),
  ('zm_cel_aeroplane', 'cosmetic', '{"en":"Aeroplane"}', '{"en":"Goal celebration for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"aeroplane","rarity":"common"}', false, 2201),
  ('zm_cel_shaka', 'cosmetic', '{"en":"Hang Loose"}', '{"en":"Goal celebration for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"shaka","rarity":"common"}', false, 2202),
  ('zm_cel_samba', 'cosmetic', '{"en":"Samba Steps"}', '{"en":"Goal celebration for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"samba","rarity":"rare"}', false, 2203),
  ('zm_cel_dab', 'cosmetic', '{"en":"Double Dab"}', '{"en":"Goal celebration for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"dab","rarity":"rare"}', false, 2204),
  ('zm_cel_zen', 'cosmetic', '{"en":"Zen Kneel"}', '{"en":"Goal celebration for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"zen","rarity":"rare"}', false, 2205),
  ('zm_cel_sky', 'cosmetic', '{"en":"To the Sky"}', '{"en":"Goal celebration for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"sky","rarity":"epic"}', false, 2206),
  ('zm_cel_siu', 'cosmetic', '{"en":"Leap and Spin"}', '{"en":"Goal celebration for Quiz Match"}', 8000, 'coins', '{"game":"zone_match","slot":"celebration","itemId":"siu","rarity":"legendary"}', false, 2207),
  ('zm_ball_quizball', 'cosmetic', '{"en":"Quizball"}', '{"en":"Ball skin for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"ball","itemId":"quizball","rarity":"common"}', false, 2300),
  ('zm_ball_winter', 'cosmetic', '{"en":"Hi-Vis Winter"}', '{"en":"Ball skin for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"ball","itemId":"winter","rarity":"common"}', false, 2301),
  ('zm_ball_pixels18', 'cosmetic', '{"en":"Pixels ''18"}', '{"en":"Ball skin for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"ball","itemId":"pixels18","rarity":"common"}', false, 2302),
  ('zm_ball_triads78', 'cosmetic', '{"en":"Triangles ''78"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"triads78","rarity":"rare"}', false, 2303),
  ('zm_ball_aztec86', 'cosmetic', '{"en":"Mosaic ''86"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"aztec86","rarity":"rare"}', false, 2304),
  ('zm_ball_tricolour98', 'cosmetic', '{"en":"Three Colours ''98"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"tricolour98","rarity":"rare"}', false, 2305),
  ('zm_ball_propeller06', 'cosmetic', '{"en":"Propeller ''06"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"propeller06","rarity":"rare"}', false, 2306),
  ('zm_ball_triangles10', 'cosmetic', '{"en":"Eleven Stripes ''10"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"triangles10","rarity":"rare"}', false, 2307),
  ('zm_ball_ribbons14', 'cosmetic', '{"en":"Pinwheel ''14"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"ribbons14","rarity":"rare"}', false, 2308),
  ('zm_ball_waves22', 'cosmetic', '{"en":"Waves ''22"}', '{"en":"Ball skin for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"waves22","rarity":"rare"}', false, 2309),
  ('zm_ball_leather', 'cosmetic', '{"en":"Laced Leather"}', '{"en":"Ball skin for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"leather","rarity":"epic"}', false, 2310),
  ('zm_ball_flame02', 'cosmetic', '{"en":"Flame ''02"}', '{"en":"Ball skin for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"flame02","rarity":"epic"}', false, 2311),
  ('zm_ball_starfinal', 'cosmetic', '{"en":"Star Night"}', '{"en":"Ball skin for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"starfinal","rarity":"epic"}', false, 2312),
  ('zm_ball_goldfinal06', 'cosmetic', '{"en":"Gold Final ''06"}', '{"en":"Ball skin for Quiz Match"}', 8000, 'coins', '{"game":"zone_match","slot":"ball","itemId":"goldfinal06","rarity":"legendary"}', false, 2313),
  ('zm_tifo_hoops', 'cosmetic', '{"en":"Hoops"}', '{"en":"Kick-off tifo for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"hoops","rarity":"common"}', false, 2400),
  ('zm_tifo_scarf_wall', 'cosmetic', '{"en":"Scarf Wall"}', '{"en":"Kick-off tifo for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"scarf-wall","rarity":"common"}', false, 2401),
  ('zm_tifo_torch_wave', 'cosmetic', '{"en":"Torch Wave"}', '{"en":"Kick-off tifo for Quiz Match"}', 1500, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"torch-wave","rarity":"common"}', false, 2402),
  ('zm_tifo_twelfth_man', 'cosmetic', '{"en":"Twelfth Man"}', '{"en":"Kick-off tifo for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"twelfth-man","rarity":"rare"}', false, 2403),
  ('zm_tifo_sinister_eyes', 'cosmetic', '{"en":"Sinister Eyes"}', '{"en":"Kick-off tifo for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"sinister-eyes","rarity":"rare"}', false, 2404),
  ('zm_tifo_inferno', 'cosmetic', '{"en":"Inferno"}', '{"en":"Kick-off tifo for Quiz Match"}', 3000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"inferno","rarity":"rare"}', false, 2405),
  ('zm_tifo_lookout', 'cosmetic', '{"en":"The Lookout"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"lookout","rarity":"epic"}', false, 2406),
  ('zm_tifo_devil_reveal', 'cosmetic', '{"en":"Devil Reveal"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"devil-reveal","rarity":"epic"}', false, 2407),
  ('zm_tifo_roaring_lion', 'cosmetic', '{"en":"Roaring Lion"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"roaring-lion","rarity":"epic"}', false, 2408),
  ('zm_tifo_boxer_victory', 'cosmetic', '{"en":"Boxer Victory"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"boxer-victory","rarity":"epic"}', false, 2409),
  ('zm_tifo_cannon_goal', 'cosmetic', '{"en":"Cannon to Goal"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"cannon-goal","rarity":"epic"}', false, 2410),
  ('zm_tifo_giant_scarf', 'cosmetic', '{"en":"Giant Scarf"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"giant-scarf","rarity":"epic"}', false, 2411),
  ('zm_tifo_matrix_save', 'cosmetic', '{"en":"Matrix Save"}', '{"en":"Kick-off tifo for Quiz Match"}', 5000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"matrix-save","rarity":"epic"}', false, 2412),
  ('zm_tifo_power_hero', 'cosmetic', '{"en":"Power-Up Hero"}', '{"en":"Kick-off tifo for Quiz Match"}', 8000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"power-hero","rarity":"legendary"}', false, 2413),
  ('zm_tifo_lions_cup', 'cosmetic', '{"en":"Lions'' Cup"}', '{"en":"Kick-off tifo for Quiz Match"}', 8000, 'coins', '{"game":"zone_match","slot":"tifo","itemId":"lions-cup","rarity":"legendary"}', false, 2414),
  ('zm_bundle_world_classics', 'cosmetic_bundle', '{"en":"World Classics"}', '{"en":"4 items, 25% off the ones you don''t own yet"}', 9000, 'coins', '{"game":"zone_match","bundleId":"worldClassics","slot":"ball","items":["zm_ball_triads78","zm_ball_aztec86","zm_ball_tricolour98","zm_ball_ribbons14"],"discountPercent":25}', false, 2500),
  ('zm_bundle_party_moves', 'cosmetic_bundle', '{"en":"Party Moves"}', '{"en":"3 items, 25% off the ones you don''t own yet"}', 3375, 'coins', '{"game":"zone_match","bundleId":"partyMoves","slot":"celebration","items":["zm_cel_heart","zm_cel_aeroplane","zm_cel_shaka"],"discountPercent":25}', false, 2501)
ON CONFLICT (slug) DO NOTHING;
