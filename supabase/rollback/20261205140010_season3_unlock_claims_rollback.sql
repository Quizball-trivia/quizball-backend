-- Rollback of 20261205140010_season3_unlock_claims.sql. Run by hand after the backend is rolled back to a build without
-- claim tokens (or with SEASON3_UNLOCKS_ENABLED off). Claim tokens and the start marker are presentation state only:
-- dropping them loses nothing a member owns. Bounded locks: it gives up rather than queue behind live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TABLE IF EXISTS public.unlock_feed_state;
ALTER TABLE IF EXISTS public.unlock_events DROP COLUMN IF EXISTS claim_token;
COMMIT;
