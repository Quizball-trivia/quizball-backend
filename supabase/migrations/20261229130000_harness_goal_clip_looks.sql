-- What the clip of a goal shows, as somebody saw it (harness.goal-boards.ts): the Goal maker draws from the good ones first and from none without the live move.
-- By goal AND clip: two goals may have the same video, and it may show the one and not the other. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.goal_clip_looks (
  goal_id     uuid NOT NULL REFERENCES public.goal_choreographies (id) ON DELETE CASCADE,
  clip        text NOT NULL,
  -- "whole": the move at life's pace until the ball is in; "late": it begins after the move did; "replays": only replays or slow motion; "none": not this goal.
  shows       text NOT NULL CHECK (shows IN ('whole', 'late', 'replays', 'none')),
  -- We put this clip together from parts of a video: what is drawn from it is decided by a person, never by the gate.
  cut         boolean NOT NULL DEFAULT false,
  why         text NOT NULL DEFAULT '',
  looked_by   text NOT NULL,
  looked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (goal_id, clip)
);
ALTER TABLE harness.goal_clip_looks ENABLE ROW LEVEL SECURITY;

INSERT INTO harness.policies (key, value, note) VALUES
  ('goals.most_waiting', '12'::jsonb, 'Goal maker: when so many goals wait for a person, no new ones are drawn.')
ON CONFLICT (key) DO NOTHING;

-- This gate asks for more: an older server, which knows nothing of these clips and of a board that begins late, puts no goal in the game any more.
CREATE OR REPLACE FUNCTION harness.goal_gate_version() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = harness, pg_temp AS $$ SELECT 3 $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT ALL ON harness.goal_clip_looks TO service_role; END IF;
END $$;

NOTIFY pgrst, 'reload schema';
