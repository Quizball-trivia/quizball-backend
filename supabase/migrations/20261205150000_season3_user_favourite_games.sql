-- Season 3 Play page favourites (BACKEND-COMPLETION-PLAN.md W7): a member's pinned games, in their order, synced across
-- devices. user_favourite_games has one row per pinned game (`position` = its place on the page);
-- user_favourite_lists has one row per member who ever saved a list (an emptied list too), so "never saved" and
-- "saved empty" differ, and it is the row a save locks first (concurrent saves queue; the last one wins whole). A save
-- replaces the member's games in one transaction. New, empty tables: only the /api/v1/play routes use them. Private:
-- RLS on, no client grants.
-- Rollback: supabase/rollback/20261205150000_season3_user_favourite_games_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.user_favourite_lists (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.user_favourite_lists ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_favourite_lists FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.user_favourite_games (
  user_id uuid NOT NULL REFERENCES public.user_favourite_lists(user_id) ON DELETE CASCADE,
  game text NOT NULL,
  position integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game),
  CONSTRAINT chk_user_favourite_games_game CHECK (game ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,63}$'),
  CONSTRAINT chk_user_favourite_games_position CHECK (position >= 0 AND position < 30)
);
ALTER TABLE public.user_favourite_games ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_favourite_games FROM PUBLIC, anon, authenticated;
