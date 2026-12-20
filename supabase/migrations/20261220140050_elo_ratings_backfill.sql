-- Ratings and receipts written on the old scale (RP = 600 + 2 x (mmr - 1000)) move to Elo (`rp` = `mmr`). They exist
-- only where Season 3 opened before Elo (staging: about 200 ratings and 230 receipts); elsewhere nothing matches.
-- The old values are kept in two side tables first, so the rollback restores them exactly. Receipts keep the formula
-- version that computed them. Only rows still on the old scale change: a rerun is a no-op.
-- Rollback: supabase/rollback/20261220140050_elo_ratings_backfill_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.elo_backfill_game_ratings (
  subject_id uuid NOT NULL, game_key text NOT NULL, season_id integer NOT NULL,
  mmr double precision NOT NULL, rp integer NOT NULL, peak_rp integer NOT NULL, games integer NOT NULL,
  PRIMARY KEY (subject_id, game_key, season_id)
);
CREATE TABLE IF NOT EXISTS public.elo_backfill_rating_changes (
  source text NOT NULL, match_id uuid NOT NULL, seat_user_id uuid NOT NULL,
  old_rp integer NOT NULL, new_rp integer NOT NULL, delta_rp integer NOT NULL,
  PRIMARY KEY (source, match_id, seat_user_id)
);
ALTER TABLE public.elo_backfill_game_ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.elo_backfill_rating_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.elo_backfill_game_ratings, public.elo_backfill_rating_changes FROM PUBLIC, anon, authenticated;

INSERT INTO public.elo_backfill_game_ratings (subject_id, game_key, season_id, mmr, rp, peak_rp, games)
SELECT subject_id, game_key, season_id, mmr, rp, peak_rp, games FROM public.game_ratings
WHERE rp IS DISTINCT FROM round(mmr)::int
ON CONFLICT DO NOTHING;

INSERT INTO public.elo_backfill_rating_changes (source, match_id, seat_user_id, old_rp, new_rp, delta_rp)
SELECT source, match_id, seat_user_id, old_rp, new_rp, delta_rp FROM public.rating_changes
WHERE old_rp IS DISTINCT FROM round(old_mmr)::int OR new_rp IS DISTINCT FROM round(new_mmr)::int
ON CONFLICT DO NOTHING;

UPDATE public.game_ratings SET
  mmr = round(mmr),
  rp = round(mmr)::int,
  peak_rp = CASE WHEN peak_rp > 0 THEN GREATEST(round(mmr)::int, round(1000 + (peak_rp - 600) / 2.0)::int) ELSE 0 END
WHERE rp IS DISTINCT FROM round(mmr)::int;

UPDATE public.rating_changes SET
  old_rp = round(old_mmr)::int, new_rp = round(new_mmr)::int, delta_rp = round(new_mmr)::int - round(old_mmr)::int
WHERE old_rp IS DISTINCT FROM round(old_mmr)::int OR new_rp IS DISTINCT FROM round(new_mmr)::int;
