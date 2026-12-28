-- One board of a goal on its way, now with the last look too. It takes the place of harness_goal_boards_open.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS harness_goal_boards_one_open ON harness.goal_boards (goal_id) WHERE state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting', 'live');
