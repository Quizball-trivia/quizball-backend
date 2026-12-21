-- Season 3: the online queue of room games (one search per player waiting for a 1v1 table). A new, empty table.
-- Private: RLS on, no client grants. Rollback: supabase/rollback/20261130100010_online_queue_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- `id` is the screen's own search id (a reload re-attaches to it). Until `human_only_until` only another person can
-- take the seat; from `bot_join_at` (sampled once, when the search starts) a roster bot may. Pairing, bot seating and
-- cancelling all decide on this row under its lock.
CREATE TABLE IF NOT EXISTS public.room_searches (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game text NOT NULL,
  engine_version integer NOT NULL,
  options_key text NOT NULL,
  queue text NOT NULL DEFAULT 'ranked',
  is_guest boolean NOT NULL DEFAULT false,
  locale text,
  status text NOT NULL DEFAULT 'searching',
  reason text,
  failures smallint NOT NULL DEFAULT 0,
  match_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- When the player's screen was last seen connected (a search whose player is gone ends after a grace).
  seen_at timestamptz NOT NULL DEFAULT now(),
  human_only_until timestamptz NOT NULL,
  bot_join_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_room_searches_status CHECK (status IN ('searching', 'seated', 'cancelled', 'expired')),
  CONSTRAINT chk_room_searches_seated CHECK ((status = 'seated') = (match_id IS NOT NULL)),
  CONSTRAINT chk_room_searches_times CHECK (bot_join_at >= human_only_until AND human_only_until >= created_at AND expires_at > created_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_searches_one_open ON public.room_searches (user_id) WHERE status = 'searching';
CREATE INDEX IF NOT EXISTS idx_room_searches_bucket ON public.room_searches (game, queue, engine_version, options_key, created_at) WHERE status = 'searching';
CREATE INDEX IF NOT EXISTS idx_room_searches_match ON public.room_searches (match_id) WHERE match_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_room_searches_purge ON public.room_searches (updated_at) WHERE status <> 'searching';
ALTER TABLE public.room_searches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_searches FROM PUBLIC, anon, authenticated;
