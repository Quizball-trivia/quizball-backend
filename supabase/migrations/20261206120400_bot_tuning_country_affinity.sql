-- Share of bot pairings that prefer a bot from the player's own country, and from its language group (es, pt, en …).
-- NULL = code default (0.60 / 0.25); the rest of pairings take the nearest-RP bot from anywhere.
ALTER TABLE public.bot_tuning_overrides
  ADD COLUMN IF NOT EXISTS same_country_share numeric NULL,
  ADD COLUMN IF NOT EXISTS same_language_share numeric NULL;

ALTER TABLE public.bot_tuning_overrides
  DROP CONSTRAINT IF EXISTS bot_tuning_country_affinity_rail;
ALTER TABLE public.bot_tuning_overrides
  ADD CONSTRAINT bot_tuning_country_affinity_rail CHECK (
    (same_country_share IS NULL OR same_country_share BETWEEN 0 AND 1)
    AND (same_language_share IS NULL OR same_language_share BETWEEN 0 AND 1)
    AND COALESCE(same_country_share, 0.60) + COALESCE(same_language_share, 0.25) <= 1
  );
