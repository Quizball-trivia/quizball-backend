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

-- What is drawn from a clip we put together, or from one that does not show the whole move, is for a person to decide. The copy a board goes by (`from`: what it was copied from) is the same video.
CREATE FUNCTION harness.goal_for_person(b harness.goal_boards) RETURNS boolean LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM harness.goal_clip_looks l WHERE l.goal_id = b.goal_id AND l.clip IN (b.clip, b.said ->> 'from') AND (l.cut OR l.shows <> 'whole'))
$$;

-- Marks those on their way or waiting, for good. What only the gate wanted of them (a blind reader, a second look, a repair) stops: a job nobody has begun is taken back, one that runs is found when it is done.
-- Whoever calls this holds the lock of the maker's round ('harness_goal_boards').
CREATE FUNCTION harness.goal_boards_to_person() RETURNS integer LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
DECLARE n integer;
BEGIN
  UPDATE harness.jobs j SET status = 'cancelled', finished_at = now(), error = 'a person decides on this goal' FROM harness.goal_boards b
   WHERE j.id = b.job_id AND j.status = 'queued' AND NOT b.said ? 'hand' AND (b.state IN ('read', 'look') OR (b.state IN ('draw', 'check') AND b.said ? 'gate_work')) AND harness.goal_for_person(b);
  UPDATE harness.goal_boards b SET said = (b.said - CASE WHEN b.said ? 'gate_work' THEN '{gate_work,stood}' ELSE '{}' END::text[]) || '{"hand": "clip"}'::jsonb || CASE WHEN g.gate AND b.state IN ('draw', 'check') THEN jsonb_build_object('held', b.state) ELSE '{}'::jsonb END,
         state = CASE WHEN g.gate THEN 'waiting' ELSE b.state END, job_id = CASE WHEN g.gate THEN NULL ELSE b.job_id END, answer = CASE WHEN g.gate THEN NULL ELSE b.answer END, updated_at = now()
    FROM (SELECT o.id, o.state IN ('read', 'look') OR (o.state IN ('draw', 'check') AND o.said ? 'gate_work') AS gate FROM harness.goal_boards o) g
   WHERE g.id = b.id AND b.state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting') AND NOT b.said ? 'hand' AND harness.goal_for_person(b)
     AND (NOT g.gate OR b.job_id IS NULL OR EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = b.job_id AND j.status = 'cancelled'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT ALL ON harness.goal_clip_looks TO service_role; GRANT EXECUTE ON FUNCTION harness.goal_for_person(harness.goal_boards), harness.goal_boards_to_person() TO service_role; END IF;
END $$;

NOTIFY pgrst, 'reload schema';
