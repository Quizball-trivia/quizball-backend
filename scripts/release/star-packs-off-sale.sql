-- Takes the Star Packs off sale. Buyers keep what they have; a checkout already open can still be paid and is delivered.
BEGIN;
SET LOCAL lock_timeout = '3s';
UPDATE public.store_products SET is_active = false WHERE type = 'chest' AND metadata->>'starPack' = 'true';
COMMIT;
