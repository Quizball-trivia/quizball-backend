-- The accepted spellings a past day had when its rounds were last copied (harness.duel-days.ts): what a copy has beside
-- them was added to the copy, and stays when the day is copied again. {version: of which
-- look (the column version), rounds: {item: {whose: [spelling]}}}. Null: not written down yet.
SET LOCAL lock_timeout = '5s';
ALTER TABLE harness.past_days ADD COLUMN IF NOT EXISTS spellings jsonb;
