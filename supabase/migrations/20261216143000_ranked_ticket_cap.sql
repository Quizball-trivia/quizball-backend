-- Intentionally empty. This file once capped ranked tickets at 3 (rewriting every user above it and narrowing
-- users.tickets to <= 3). Ranked tickets were removed instead (20261220201500_remove_ranked_tickets), so on databases
-- that had not run it yet (production) it must not rewrite ~100k users for a feature that no longer exists.
-- Databases that already ran the original (staging) keep its result; the runner never re-runs a recorded version.
SELECT 1;
