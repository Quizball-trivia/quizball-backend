-- The round of Kick Off copies (harness.kick-off-copies.ts) asks every three minutes which answers were changed since its last
-- look. Without this it reads the whole table each time. Alone in its file: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_question_payloads_updated_at ON public.question_payloads (updated_at);
