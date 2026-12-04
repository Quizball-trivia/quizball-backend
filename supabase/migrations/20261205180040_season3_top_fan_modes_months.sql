-- Season 3 Top Fan, second review (BACKEND-WAVE3-REVIEW-2-sol-6.2): (1) each game's competition mode (the doc's
-- replayable / once-a-day / both) is recorded with its activation, never inferred from a month's finishes; a row
-- without a mode counts as not activated. (2) top_fan_months: the month-level freeze marker, written in the same
-- transaction as every game's frozen cohort, with the activation roster that decided the month. A game activated
-- after its month was frozen is never frozen for that month. Additive; new table private (RLS on, no client grants).
-- Rollback: supabase/rollback/20261205180040_season3_top_fan_modes_months_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.top_fan_games ADD COLUMN IF NOT EXISTS mode text;
ALTER TABLE public.top_fan_games DROP CONSTRAINT IF EXISTS chk_top_fan_games_mode;
ALTER TABLE public.top_fan_games ADD CONSTRAINT chk_top_fan_games_mode CHECK (mode IS NULL OR mode IN ('replayable', 'once_a_day', 'both'));

CREATE TABLE IF NOT EXISTS public.top_fan_months (
  month text PRIMARY KEY,
  -- { "<game>": { "eligibleFrom": "YYYY-MM-DD", "mode": "…" } } for every activation on or before the month's end.
  roster jsonb NOT NULL,
  rule_version integer NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_top_fan_months_month CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
ALTER TABLE public.top_fan_months ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.top_fan_months FROM PUBLIC, anon, authenticated;
