-- Season 3: server-verified classic Daily Challenges. One attempt per member, challenge and UTC day holds the day's
-- set with its answers (never sent to the browser unresolved) and the per-item play state; the server opens items,
-- judges every step against the database clock and settles the completion itself. A guest (the public Stat Sniper
-- page) plays the day's frozen guest set the same way and may replay once an attempt is finished.
-- New, empty table: nothing reads or writes it while SEASON3_REWARDS_ENABLED is off. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261130170000_daily_challenge_attempts_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.daily_challenge_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  guest_id uuid REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  challenge_type text NOT NULL,
  challenge_day date NOT NULL,
  locale text NOT NULL,
  -- The public session header (title, counts, timings) and the full items with their answers (server only).
  header jsonb NOT NULL,
  items jsonb NOT NULL,
  item_states jsonb NOT NULL,
  -- Run-level state (Money Drop bank and lifelines, …).
  run jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The item being played: -1 before the first is opened.
  current_index integer NOT NULL DEFAULT -1,
  item_opened_at timestamptz,
  item_deadline timestamptz,
  first_opened_at timestamptz,
  score integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'playing',
  ended_at timestamptz,
  completion_id uuid,
  -- What the settle recorded (score, perfect, the completion result shown on the results screen).
  result jsonb,
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_daily_challenge_attempts_owner CHECK ((user_id IS NULL) <> (guest_id IS NULL)),
  CONSTRAINT chk_daily_challenge_attempts_state CHECK (state IN ('playing', 'finished'))
);
ALTER TABLE public.daily_challenge_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_challenge_attempts FROM PUBLIC, anon, authenticated;

-- A member gets one attempt a day per challenge: no reroll by starting again.
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_challenge_attempts_member_day
  ON public.daily_challenge_attempts (user_id, challenge_type, challenge_day) WHERE user_id IS NOT NULL;
-- A guest has at most one open attempt per challenge and day (a replay starts after the last one finished).
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_challenge_attempts_guest_open
  ON public.daily_challenge_attempts (guest_id, challenge_type, challenge_day) WHERE guest_id IS NOT NULL AND state = 'playing';
CREATE INDEX IF NOT EXISTS idx_daily_challenge_attempts_guest
  ON public.daily_challenge_attempts (guest_id, challenge_type, challenge_day) WHERE guest_id IS NOT NULL;
-- The idle sweeper's scan: open attempts by last activity.
CREATE INDEX IF NOT EXISTS idx_daily_challenge_attempts_open_updated
  ON public.daily_challenge_attempts (updated_at) WHERE state = 'playing';
