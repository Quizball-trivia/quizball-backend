-- Season 3 Top Fan, the monthly title per game (docs/season3/SIMULATION-TOP-FAN.md, BACKEND-COMPLETION-PLAN.md §7 W5).
-- The by-hand monthly writer's frozen cohort (scripts/top-fan-month.ts --apply is the only writer):
-- top_fan_groups: one row per month and canonical game it froze (the field, the places, why nothing was awarded);
-- top_fan_awards: one receipt per month, game and member who qualified; granted_at is set in the member's own
-- transaction with the badge grant, so a rerun grants nothing twice and an interrupted run resumes with the rest.
-- New, empty tables. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205180000_season3_top_fan_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.top_fan_groups (
  month text NOT NULL,
  game_key text NOT NULL,
  status text NOT NULL,
  players integer NOT NULL,
  places integer NOT NULL,
  qualifiers integer NOT NULL,
  cut_days integer,
  rule_version integer NOT NULL,
  -- Aggregates only (first recorded day, held days, the best standing left out), never a member or game content.
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, game_key),
  CONSTRAINT chk_top_fan_groups_month CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT chk_top_fan_groups_status CHECK (status IN ('awarded', 'no_qualifier', 'small_field', 'partial_month')),
  CONSTRAINT chk_top_fan_groups_counts CHECK (players >= 0 AND places >= 0 AND qualifiers >= 0)
);
ALTER TABLE public.top_fan_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.top_fan_groups FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.top_fan_awards (
  month text NOT NULL,
  game_key text NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  fan_days integer NOT NULL,
  finishes integer NOT NULL,
  good_days integer NOT NULL,
  position integer NOT NULL,
  grant_id uuid,
  granted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, game_key, user_id),
  CONSTRAINT fk_top_fan_awards_group FOREIGN KEY (month, game_key) REFERENCES public.top_fan_groups (month, game_key)
);
-- The users foreign key's cascade looks receipts up by member.
CREATE INDEX IF NOT EXISTS idx_top_fan_awards_user ON public.top_fan_awards (user_id);
ALTER TABLE public.top_fan_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.top_fan_awards FROM PUBLIC, anon, authenticated;
