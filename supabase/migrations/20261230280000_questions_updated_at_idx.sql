-- HQ asks before every publication which questions came in or were changed since its last look. Without this it reads
-- the whole table each time. Alone in its file: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_questions_updated_at ON public.questions (updated_at);
