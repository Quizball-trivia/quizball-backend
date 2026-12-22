-- Undoes Elo itself. To undo only the renumbering (staging had Elo under 20261220140000 already), run nothing.
-- To apply Elo again later, delete this file's version from supabase_migrations.schema_migrations too.
-- Run with psql -v ON_ERROR_STOP=1: it is one transaction, all or nothing.
-- Back to the old scale. Run with the code from before Elo deployed and no rated match running, before
-- 20261221200000_elo_ratings_rollback.sql. Receipts (written once) converted by the backfill get their kept values
-- back; a rating that played no game since the backfill too. Everything that moved on Elo is converted by the old formula,
-- as is a guest rating claimed by an account since (its key changed). Only staging holds old-scale rows.
BEGIN;
SET LOCAL lock_timeout = '3s';
UPDATE public.rating_changes c SET
  old_rp = GREATEST(0, 600 + 2 * (c.old_rp - 1000)), new_rp = GREATEST(0, 600 + 2 * (c.new_rp - 1000)),
  delta_rp = GREATEST(0, 600 + 2 * (c.new_rp - 1000)) - GREATEST(0, 600 + 2 * (c.old_rp - 1000))
WHERE NOT EXISTS (SELECT 1 FROM public.elo_backfill_rating_changes b WHERE (b.source, b.match_id, b.seat_user_id) = (c.source, c.match_id, c.seat_user_id));
UPDATE public.rating_changes c SET old_rp = b.old_rp, new_rp = b.new_rp, delta_rp = b.delta_rp
FROM public.elo_backfill_rating_changes b WHERE (b.source, b.match_id, b.seat_user_id) = (c.source, c.match_id, c.seat_user_id);
CREATE TEMP TABLE untouched ON COMMIT DROP AS
SELECT b.* FROM public.elo_backfill_game_ratings b JOIN public.game_ratings g USING (subject_id, game_key, season_id)
WHERE g.games = b.games AND g.mmr = round(b.mmr) AND g.rp = round(b.mmr)::int;
UPDATE public.game_ratings g SET rp = GREATEST(0, 600 + 2 * (g.rp - 1000)), peak_rp = CASE WHEN g.peak_rp > 0 THEN GREATEST(0, 600 + 2 * (g.peak_rp - 1000)) ELSE 0 END
WHERE NOT EXISTS (SELECT 1 FROM untouched u WHERE (u.subject_id, u.game_key, u.season_id) = (g.subject_id, g.game_key, g.season_id));
UPDATE public.game_ratings g SET mmr = u.mmr, rp = u.rp, peak_rp = u.peak_rp
FROM untouched u WHERE (u.subject_id, u.game_key, u.season_id) = (g.subject_id, g.game_key, g.season_id);
DROP TABLE public.elo_backfill_rating_changes, public.elo_backfill_game_ratings;
COMMIT;
