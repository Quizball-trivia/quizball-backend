-- What went into the goals before 20261228200000 counted it, or while that was rolled back. A run is counted once.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

INSERT INTO harness.goal_calls (run_id, goal_id, kind, at)
SELECT r.id, b.goal_id, j.kind, r.started_at
  FROM harness.jobs j
  JOIN harness.runs r ON r.job_id = j.id
  JOIN harness.goal_boards b ON b.id::text = j.input ->> 'board'
 WHERE j.kind IN ('goal_draw', 'goal_check', 'goal_facts', 'goal_read', 'goal_look')
ON CONFLICT (run_id) DO NOTHING;
