-- Season 3 unlock feed, second step (wave 2 review): each claim gets a token, so only the device that holds the
-- current claim can mark an unlock seen (a claim another device took over after it went stale is not acknowledged by
-- the first); and the feed's start time, so the claim's repair of a lost announcement never reaches grants made
-- before the feed first served anyone. Adds a nullable column (no rewrite) and a one-row table. Private: RLS on, no
-- client grants. 20261205140000 is left as it was (already applied locally).
-- Rollback: supabase/rollback/20261205140010_season3_unlock_claims_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.unlock_events ADD COLUMN IF NOT EXISTS claim_token uuid;

-- Written once, by the first feed read while SEASON3_UNLOCKS_ENABLED is on.
CREATE TABLE IF NOT EXISTS public.unlock_feed_state (
  id smallint PRIMARY KEY DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_unlock_feed_state_one CHECK (id = 1)
);
ALTER TABLE public.unlock_feed_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.unlock_feed_state FROM PUBLIC, anon, authenticated;
