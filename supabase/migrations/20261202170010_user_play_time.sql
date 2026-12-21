-- Season 3 play time ("hours on record", docs/season3/IDENTITY-AND-COLLECTION.md §1; changelog 4b27). A derived
-- rollup, rebuilt per member from the game tables (src/modules/play-time): one row per member, game and UTC day of the
-- finish, plus the member's last rebuild and the rules version it used. Nothing writes here but that rebuild, so the
-- tables can be emptied at any time (the next read rebuilds). Additive.
-- Rollback: supabase/rollback/20261202170010_user_play_time_rollback.sql
CREATE TABLE IF NOT EXISTS public.user_play_time (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  day date NOT NULL,
  ms bigint NOT NULL DEFAULT 0 CHECK (ms >= 0),
  plays integer NOT NULL DEFAULT 0 CHECK (plays >= 0),
  wins integer NOT NULL DEFAULT 0 CHECK (wins >= 0),
  decided integer NOT NULL DEFAULT 0 CHECK (decided >= 0),
  last_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, game_key, day)
);
ALTER TABLE public.user_play_time ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_play_time FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.user_play_time_state (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  computed_at timestamptz NOT NULL,
  rules_version integer NOT NULL
);
ALTER TABLE public.user_play_time_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_play_time_state FROM PUBLIC, anon, authenticated;
