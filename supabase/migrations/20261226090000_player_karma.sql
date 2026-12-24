-- Karma: one score per player over the ranked games (100 to start). Leaving a ranked match lowers it and makes the
-- player wait before the next one; finishing raises it. Read and written only while KARMA_ENABLED is on.
SET LOCAL lock_timeout = '3s';

CREATE TABLE public.player_karma (
  user_id       uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  score         integer NOT NULL DEFAULT 100 CHECK (score BETWEEN 0 AND 100),
  -- No ranked search before this moment.
  blocked_until timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- One line per seat and match: the key makes a repeated settlement (or a leave already counted) change nothing.
CREATE TABLE public.karma_events (
  source       text NOT NULL CHECK (source IN ('room', 'grid', 'auction')),
  match_id     uuid NOT NULL,
  -- The seat in the match; user_id is whose karma moved (a guest's seat may belong to an account by now).
  seat_user_id uuid NOT NULL,
  user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  reason       text NOT NULL CHECK (reason IN ('finished', 'quit', 'away')),
  delta        integer NOT NULL,
  score_after  integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, match_id, seat_user_id)
);
CREATE INDEX karma_events_user_idx ON public.karma_events (user_id, created_at DESC);

-- "I am leaving", said on purpose: tells a quit from a lost connection when the match settles.
CREATE TABLE public.karma_quits (
  source     text NOT NULL CHECK (source IN ('room', 'grid', 'auction')),
  match_id   uuid NOT NULL,
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, match_id, user_id)
);

-- A vote to play one match without karma. Every seat has to agree; each player may ask once per match.
CREATE TABLE public.karma_votes (
  source     text NOT NULL CHECK (source IN ('room', 'grid', 'auction')),
  match_id   uuid NOT NULL,
  started_by uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  -- [{ userId, yes, at }]: the answers given; a computer seat's is written at the start with the moment it is given.
  answers    jsonb NOT NULL,
  -- How many answers it takes.
  seats      integer NOT NULL CHECK (seats >= 2),
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (source, match_id, started_by)
);

ALTER TABLE public.player_karma ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.karma_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.karma_quits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.karma_votes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.player_karma, public.karma_events, public.karma_quits, public.karma_votes FROM PUBLIC, anon, authenticated;
