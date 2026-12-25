-- HQ → Content → Countries: an order for one country can be several briefs (one per difficulty, 20 questions at most).
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.briefs
  ADD COLUMN IF NOT EXISTS market   text,
  ADD COLUMN IF NOT EXISTS for_game text,
  ADD COLUMN IF NOT EXISTS order_id uuid;
COMMENT ON COLUMN harness.briefs.market IS 'The country it was ordered for (markets.code); null: for everybody';
COMMENT ON COLUMN harness.briefs.for_game IS 'The game it was ordered for (its key in HQ)';
COMMENT ON COLUMN harness.briefs.order_id IS 'The briefs of one order share it';

-- "For players in …: " goes in front of what a person writes, which may itself be 300 letters.
ALTER TABLE harness.briefs DROP CONSTRAINT IF EXISTS briefs_topic_check;
ALTER TABLE harness.briefs ADD CONSTRAINT briefs_topic_check CHECK (length(topic) <= 400);
