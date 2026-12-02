-- migrate:no-transaction
-- Admin person journey: one player's Weekend League answers (the other wl_answers indexes don't lead with user_id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS wl_answers_user_idx ON public.wl_answers (user_id, tournament_id, game_index);
