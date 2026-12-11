-- Season awards + recap (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2): a closed season's frozen result — every
-- participant's recap, the season's awards and Team of the Season — and the receipts of what was granted from it.
-- Written only by the by-hand job (scripts/season-awards.ts); the API reads it once a run is published. New, empty
-- tables. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261211150000_season_awards_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One run per season. Frozen once (`frozen_at`, with the result rows below in the same transaction); `digest` is the
-- hash of that result the owner approves; grants refuse unless `approved_digest = digest`; the API shows nothing until
-- `published_at`. The recap window is the season's: [opens_at, closes_at).
CREATE TABLE IF NOT EXISTS public.season_award_runs (
  season integer PRIMARY KEY,
  rules_version integer NOT NULL,
  season_from timestamptz NOT NULL,
  season_to timestamptz NOT NULL,
  reset_batch_id uuid REFERENCES public.ranked_reset_batches(id),
  totals jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The whole frozen result (the manifest the digest is the hash of). Immutable: it outlives the per-member rows
  -- below, which cascade away with a deleted account; grants read this, never those rows.
  result jsonb NOT NULL,
  digest text NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  approved_digest text,
  approved_at timestamptz,
  granted_at timestamptz,
  published_at timestamptz,
  opens_at timestamptz,
  closes_at timestamptz,
  CONSTRAINT chk_season_award_runs_season CHECK (season >= 1),
  CONSTRAINT chk_season_award_runs_span CHECK (season_to > season_from),
  CONSTRAINT chk_season_award_runs_window CHECK (closes_at IS NULL OR opens_at IS NULL OR closes_at > opens_at)
);
ALTER TABLE public.season_award_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_award_runs FROM PUBLIC, anon, authenticated;

-- Every member who played in the season: what the login recap needs (days, plays) and, for active players only, the
-- story (`story`, null below the bar). One `seen_at` per season and member: the recap is acknowledged once.
CREATE TABLE IF NOT EXISTS public.season_recaps (
  season integer NOT NULL REFERENCES public.season_award_runs(season),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  days integer NOT NULL,
  plays integer NOT NULL,
  tier text,
  rp integer,
  story jsonb,
  seen_at timestamptz,
  PRIMARY KEY (season, user_id),
  CONSTRAINT chk_season_recaps_counts CHECK (days >= 1 AND plays >= 0)
);
ALTER TABLE public.season_recaps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_recaps FROM PUBLIC, anon, authenticated;

-- The season's awards. `scope` is never null ('' when the award has none; the game for a cup, the country for an
-- ambassador). Exclusive awards (one winner per season, award and scope) are enforced by the partial index; joint
-- awards (Explorer, Ever-present) may have several winners.
CREATE TABLE IF NOT EXISTS public.season_awards (
  season integer NOT NULL REFERENCES public.season_award_runs(season),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  award_key text NOT NULL,
  scope text NOT NULL DEFAULT '',
  exclusive boolean NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (season, user_id, award_key, scope),
  CONSTRAINT chk_season_awards_key CHECK (award_key ~ '^[a-z][a-z0-9_]*$')
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_season_awards_exclusive ON public.season_awards (season, award_key, scope) WHERE exclusive;
ALTER TABLE public.season_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_awards FROM PUBLIC, anon, authenticated;

-- Team of the Season: one member per place (XI, bench, manager), each place a game; a member stands in one place only.
CREATE TABLE IF NOT EXISTS public.season_tots (
  season integer NOT NULL REFERENCES public.season_award_runs(season),
  slot text NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  game_rank integer NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (season, slot),
  CONSTRAINT uq_season_tots_member UNIQUE (season, user_id),
  CONSTRAINT chk_season_tots_rank CHECK (game_rank >= 1)
);
ALTER TABLE public.season_tots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_tots FROM PUBLIC, anon, authenticated;

-- One receipt per season, member and reward, written in the member's transaction with the reward: a stopped grant run
-- resumes where it stopped and a rerun writes nothing. reward_key: 'badge' | 'title:<award>[:<scope>]' |
-- 'item:<product slug>' | 'tier'. ref: the badge grant id or product id (null when withheld).
CREATE TABLE IF NOT EXISTS public.season_award_receipts (
  season integer NOT NULL REFERENCES public.season_award_runs(season),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  reward_key text NOT NULL,
  kind text NOT NULL,
  ref text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season, user_id, reward_key),
  CONSTRAINT chk_season_award_receipts_kind CHECK (kind IN ('badge', 'title', 'item', 'tier'))
);
ALTER TABLE public.season_award_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_award_receipts FROM PUBLIC, anon, authenticated;

-- The recap's kill switch (fail closed: a missing row or a failed read is off). Off until the owner publishes.
INSERT INTO public.runtime_switches (key, enabled, note)
VALUES ('season_recap', false, 'Season awards recap + honours + team API (modules/season-awards)')
ON CONFLICT (key) DO NOTHING;
