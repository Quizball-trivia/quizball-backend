-- Rollback of 20270104150000_goal_clip_whole_only.sql: a cut clip holds its goal for a person again.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION harness.goal_for_person(b harness.goal_boards) RETURNS boolean LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM harness.goal_clip_looks l WHERE l.goal_id = b.goal_id AND l.clip IN (b.clip, b.said ->> 'from') AND (l.cut OR l.shows <> 'whole'))
$$;
