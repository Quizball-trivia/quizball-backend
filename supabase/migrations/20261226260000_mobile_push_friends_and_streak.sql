-- Phone notifications: streak reminders, friend requests and game invites join the daily and new-game ones.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Off until the player turns them on, like the others.
ALTER TABLE public.mobile_push_preferences
  ADD COLUMN IF NOT EXISTS streak_reminders_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS friend_requests_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.mobile_push_events
  DROP CONSTRAINT IF EXISTS mobile_push_events_category_check,
  ADD CONSTRAINT mobile_push_events_category_check
    CHECK (category IN ('daily', 'new_games', 'test', 'streak', 'friend', 'invite'));

-- One new-game announcement a day, and one reminder a day whichever kind it is; friends' messages have their own caps.
DROP INDEX IF EXISTS public.mobile_push_event_daily_cap;
CREATE UNIQUE INDEX IF NOT EXISTS mobile_push_event_new_games_cap
  ON public.mobile_push_events (user_id, local_day) WHERE category = 'new_games';
CREATE UNIQUE INDEX IF NOT EXISTS mobile_push_event_reminder_cap
  ON public.mobile_push_events (user_id, local_day) WHERE category IN ('daily', 'streak');
