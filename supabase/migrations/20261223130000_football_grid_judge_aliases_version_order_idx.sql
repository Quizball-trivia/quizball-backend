-- migrate:no-transaction
-- A version's aliases are read page by page in id order. Without this index the planner walks the primary key across
-- every version's aliases and filters (19 s a page on staging once a few large versions were kept), so loading a
-- version timed out.
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_judge_aliases_version_order_idx
  ON public.football_grid_judge_aliases (judge_version_id, id);
