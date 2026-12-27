-- The lookup of 20261228120000 (alone in its file: CONCURRENTLY cannot run inside a transaction).
CREATE INDEX CONCURRENTLY IF NOT EXISTS wl_questions_prompt_keys_idx ON public.wl_questions USING gin (public.wl_prompt_keys(payload));
