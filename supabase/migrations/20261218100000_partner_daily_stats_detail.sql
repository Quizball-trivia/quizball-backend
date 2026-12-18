-- The rest of Table Derby's dashboard in HQ → Partners (owner, 2026-12-17):
-- per Tbilisi day, matches created and voided, each daily game's attempts and
-- completions, and practice runs, read from Table Derby's
-- td_partner_daily_stats_detail() apart from the user counts. Still integers
-- only. Null until a sync has read the day's detail; detail_source_at is when
-- Table Derby counted it, so a stale detail never passes for a fresh one.

-- A small table the sync and HQ read: never wait long for its lock.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.partner_daily_stats
  ADD COLUMN IF NOT EXISTS matches_created integer CHECK (matches_created >= 0),
  ADD COLUMN IF NOT EXISTS matches_voided integer CHECK (matches_voided >= 0),
  ADD COLUMN IF NOT EXISTS stat_sniper_attempts integer CHECK (stat_sniper_attempts >= 0),
  ADD COLUMN IF NOT EXISTS stat_sniper_completed integer CHECK (stat_sniper_completed >= 0),
  ADD COLUMN IF NOT EXISTS football_logic_attempts integer CHECK (football_logic_attempts >= 0),
  ADD COLUMN IF NOT EXISTS football_logic_completed integer CHECK (football_logic_completed >= 0),
  ADD COLUMN IF NOT EXISTS put_in_order_attempts integer CHECK (put_in_order_attempts >= 0),
  ADD COLUMN IF NOT EXISTS put_in_order_completed integer CHECK (put_in_order_completed >= 0),
  ADD COLUMN IF NOT EXISTS career_path_attempts integer CHECK (career_path_attempts >= 0),
  ADD COLUMN IF NOT EXISTS career_path_completed integer CHECK (career_path_completed >= 0),
  ADD COLUMN IF NOT EXISTS practice_runs integer CHECK (practice_runs >= 0),
  ADD COLUMN IF NOT EXISTS detail_source_at timestamptz,
  ADD COLUMN IF NOT EXISTS detail_updated_at timestamptz;
