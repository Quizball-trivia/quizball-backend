-- A clip we cut ourselves no longer holds a goal for a person by itself: if it shows the whole move, the goal goes the way
-- of every other (the second maker's blind read, the look, the gate). Only a clip that does not show the whole move does.
-- Rollback: supabase/rollbacks/20270104150000_goal_clip_whole_only_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION harness.goal_for_person(b harness.goal_boards) RETURNS boolean LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM harness.goal_clip_looks l WHERE l.goal_id = b.goal_id AND l.clip IN (b.clip, b.said ->> 'from') AND l.shows <> 'whole')
$$;
