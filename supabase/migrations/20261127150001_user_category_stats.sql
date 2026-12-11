-- Season 3: how well each player does per question category (Quiz Match category cards). Counts only — no question,
-- no answer. Additive; nothing reads it until the backend that writes it is live.
-- Rollback: supabase/rollback/20261127150001_user_category_stats_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Running totals per player, game and category: added to once per completed match, signed-in human seats only.
CREATE TABLE IF NOT EXISTS public.user_category_stats (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game text NOT NULL,
  category_id text NOT NULL,
  answered integer NOT NULL DEFAULT 0,
  correct integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game, category_id),
  CONSTRAINT chk_user_category_stats_counts CHECK (answered >= 0 AND correct >= 0 AND correct <= answered)
);

-- One row per match whose answers were counted: a match settled twice never counts twice.
CREATE TABLE IF NOT EXISTS public.user_category_stat_receipts (
  match_id uuid PRIMARY KEY REFERENCES public.room_matches(id) ON DELETE CASCADE,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_category_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_category_stat_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_category_stats, public.user_category_stat_receipts FROM PUBLIC, anon, authenticated;
