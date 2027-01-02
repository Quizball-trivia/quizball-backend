-- Set when a partner's queue starts a room match (like matches.partner_pool); null on every Quizball match.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.room_matches ADD COLUMN IF NOT EXISTS partner_pool text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_partner_pool' AND conrelid = 'public.room_matches'::regclass) THEN
    ALTER TABLE public.room_matches
      ADD CONSTRAINT chk_room_matches_partner_pool 
      CHECK (partner_pool IS NULL OR partner_pool ~ '^[a-z][a-z0-9-]{0,31}-(test|production)$') NOT VALID;
  END IF;
END $$;
