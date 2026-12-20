-- Back to the old scale. Run with the code from before Elo deployed and no rated match running.
SET LOCAL lock_timeout = '3s';
UPDATE public.rating_changes SET
  old_rp = GREATEST(0, 600 + 2 * (old_rp - 1000)), new_rp = GREATEST(0, 600 + 2 * (new_rp - 1000)),
  delta_rp = GREATEST(0, 600 + 2 * (new_rp - 1000)) - GREATEST(0, 600 + 2 * (old_rp - 1000)), formula_version = 1
WHERE formula_version = 2;
UPDATE public.game_ratings SET rp = GREATEST(0, 600 + 2 * (rp - 1000)), peak_rp = CASE WHEN peak_rp > 0 THEN GREATEST(0, 600 + 2 * (peak_rp - 1000)) ELSE 0 END;
DROP TABLE IF EXISTS public.rank_head_starts;
ALTER TABLE public.football_grid_series DROP COLUMN IF EXISTS rank_seats;
ALTER TABLE public.rating_changes DROP COLUMN IF EXISTS place;
-- (The source constraint keeps 'auction': admissions of that source may exist.)
