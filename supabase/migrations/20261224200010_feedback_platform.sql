-- Which app a message came from, so HQ can tell a phone app's bug from the website's. NULL = sent before this, or not said.
-- The list is only checked for new rows (NOT VALID): every row that is there now is NULL.
SET LOCAL lock_timeout = '5s';

-- First, as the busiest is last: HQ's own table must not wait for its lock while players' answers are held up.
ALTER TABLE harness.feedback
  ADD COLUMN IF NOT EXISTS platform text,
  ADD CONSTRAINT harness_feedback_platform CHECK (platform IN ('web', 'android', 'ios')) NOT VALID;

ALTER TABLE public.season3_survey_responses
  ADD COLUMN IF NOT EXISTS platform text,
  ADD CONSTRAINT chk_season3_survey_platform CHECK (platform IN ('web', 'android', 'ios')) NOT VALID;
ALTER TABLE public.game_feedback
  ADD COLUMN IF NOT EXISTS platform text,
  ADD CONSTRAINT chk_game_feedback_platform CHECK (platform IN ('web', 'android', 'ios')) NOT VALID;

