-- Freecroco ranked can be played as Kick Off (the room game zone_match) instead of the old ranked quiz; quota, points
-- table, settlement ledger and score events stay the same. Which game a queue join starts: 'quiz' until it is switched.
-- This and the next files change one table each, so none waits for a second table while it holds a first.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A constant default: metadata only.
ALTER TABLE public.partner_config_versions ADD COLUMN IF NOT EXISTS ranked_engine text NOT NULL DEFAULT 'quiz';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_partner_config_versions_ranked_engine' AND conrelid = 'public.partner_config_versions'::regclass) THEN
    ALTER TABLE public.partner_config_versions
      ADD CONSTRAINT chk_partner_config_versions_ranked_engine CHECK (ranked_engine IN ('quiz', 'kick_off')) NOT VALID;
  END IF;
END $$;
