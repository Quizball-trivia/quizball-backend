-- Season 3 Season XP and Season Road (docs/season3/PROGRESSION-SYSTEM.md §3, BACKEND-COMPLETION-PLAN.md W1). New,
-- empty tables: nothing reads or writes them while SEASON3_ROAD_ENABLED (with SEASON3_REWARDS_ENABLED) is off.
-- Private: RLS on, no client grants. season_id is the rank season (seasons.id) the XP was earned in, resolved from
-- the finish's own time; road_season is the catalogue's season number (store_products metadata.earn.season).
-- Rollback: supabase/rollback/20261205120000_season_road_tables_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One row per XP fact: a counted reward finish (its source, ref); a streak milestone ('streak', the streak receipt's
-- key); a ranked placement completed ('placement', '<game>:S<rank season>'); a ranked peak tier reached ('peak',
-- '<game>:S<rank season>:t<tier>').
CREATE TABLE IF NOT EXISTS public.season_xp_ledger (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  season_id integer NOT NULL,
  source text NOT NULL,
  ref text NOT NULL,
  kind text NOT NULL,
  -- Canonical game (game manifest) and Matchday day of a finish; the day's diminishing-returns count reads them.
  game_key text,
  local_day date,
  xp integer NOT NULL,
  -- Aggregates only (the XP parts, the day's count), never a question or an answer.
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL,
  backfilled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season_id, source, ref),
  CONSTRAINT chk_season_xp_ledger_kind CHECK (kind IN ('finish', 'streak', 'placement', 'peak')),
  CONSTRAINT chk_season_xp_ledger_xp CHECK (xp >= 0)
);
CREATE INDEX IF NOT EXISTS idx_season_xp_ledger_day ON public.season_xp_ledger (user_id, local_day) WHERE kind = 'finish';
ALTER TABLE public.season_xp_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_xp_ledger FROM PUBLIC, anon, authenticated;

-- The account's XP and level per season (the level is the cursor: receipts for every level up to it exist).
CREATE TABLE IF NOT EXISTS public.season_road_progress (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  season_id integer NOT NULL,
  xp integer NOT NULL DEFAULT 0,
  level smallint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season_id),
  CONSTRAINT chk_season_road_progress CHECK (xp >= 0 AND level BETWEEN 1 AND 200)
);
ALTER TABLE public.season_road_progress ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_road_progress FROM PUBLIC, anon, authenticated;

-- One receipt per level reward, written with the level-up. granted_at NULL: owed (items or badges were off, or the
-- grant failed); the next finish or Road read grants it. A retry grants what is missing and nothing twice.
CREATE TABLE IF NOT EXISTS public.road_reward_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  season_id integer NOT NULL,
  road_season smallint NOT NULL,
  level smallint NOT NULL,
  reward_key text NOT NULL,
  kind text NOT NULL,
  coins integer NOT NULL DEFAULT 0,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  granted_at timestamptz,
  CONSTRAINT uq_road_reward_receipts UNIQUE (user_id, season_id, level, reward_key),
  CONSTRAINT chk_road_reward_receipts_kind CHECK (kind IN ('skin', 'title', 'badge', 'coins', 'helpline')),
  CONSTRAINT chk_road_reward_receipts_coins CHECK (coins >= 0)
);
CREATE INDEX IF NOT EXISTS idx_road_reward_receipts_owed ON public.road_reward_receipts (user_id) WHERE granted_at IS NULL;
ALTER TABLE public.road_reward_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.road_reward_receipts FROM PUBLIC, anon, authenticated;
