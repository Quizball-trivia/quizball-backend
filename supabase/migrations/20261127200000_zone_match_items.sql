-- Season 3 Quiz Match items (docs/season3/HELPLINES-BACKEND-PLAN.md, Step A). Additive. Split into short
-- transactions so no one transaction holds the store_products lock while waiting for store_purchases (a live Stripe
-- fulfilment locks them in the other order): 20261127200000 (this: CHECK), 200010 (purchase intent columns),
-- 200020 (tables + inactive seeds), 200100 (validate), 200200 (unique index, CONCURRENTLY).
--
-- 1. store_products.type gains helpline, helpline_pack, cosmetic, cosmetic_bundle. Swapped NOT VALID (no scan under
--    the exclusive lock); 20261127200100 validates it.
-- 2. Purchase intents: store_purchases.request_id + request_slug. A retried purchase with the same request id returns
--    the first receipt and never charges twice. The partial unique index is 20261127200200 (CONCURRENTLY).
-- 3. user_game_loadouts: the cosmetic equipped per slot, per game (null = the free default).
-- 4. zone_item_spends: one row per helpline used in a match; restored_at marks the one-time refund of a cancelled match.
-- 5. user_item_grants: once-per-account free grants (the Quiz Match starter gift marker).
-- 6. The Quiz Match catalogue, seeded INACTIVE. An older backend parses every active product against the four legacy
--    types and would fail the whole listing, so activate only once this backend (tolerant readers) is live:
--      UPDATE public.store_products SET is_active = true
--      WHERE type IN ('helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle') AND metadata->>'game' = 'zone_match';
--    The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true.
--
-- Slugs: zm_<kind>_<id>, kind = helpline | pack | cel | ball | tifo | bundle; <id> = the web catalogue id in snake case
-- (mind-games -> mind_games, worldClassics -> world_classics). metadata keeps the exact web id (helplineId, packId,
-- itemId, bundleId). Prices = the web prototype catalogue (helplineDefs.ts, helplineBag.ts, locker.ts rarity bands).
-- A bundle's price_cents is its full-set price; the charge is computed at purchase: 25 % off the children not owned.
-- Free defaults (Classic Jump, Classic ball, Matchday Mix tifo) are not products.
--
-- Rollback: supabase/rollback/20261127200000_zone_match_items_rollback.sql
ALTER TABLE public.store_products
  DROP CONSTRAINT IF EXISTS store_products_type_check;
ALTER TABLE public.store_products
  ADD CONSTRAINT store_products_type_check
  CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle'))
  NOT VALID;
