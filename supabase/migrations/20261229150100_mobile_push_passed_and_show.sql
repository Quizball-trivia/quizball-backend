-- Phone notifications: a friend went ahead in a game's ranking, and the Monday show starts soon.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Off until the player turns them on, like the others.
ALTER TABLE public.mobile_push_preferences
  ADD COLUMN IF NOT EXISTS friend_passed_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS show_reminders_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.mobile_push_events
  DROP CONSTRAINT IF EXISTS mobile_push_events_category_check,
  ADD CONSTRAINT mobile_push_events_category_check
    CHECK (category IN ('daily', 'new_games', 'test', 'streak', 'friend', 'invite', 'passed', 'show'));
