-- The round of Kick Off copies (harness.kick-off-copies.ts) asks every three minutes which answers were changed since its last
-- look. Without this it reads the whole table each time. Not CONCURRENTLY: that needs settings on the connection itself, and
-- fifty thousand rows are read in a moment. Only writes to questions wait for it.
SET LOCAL lock_timeout = '3s';
CREATE INDEX IF NOT EXISTS idx_question_payloads_updated_at ON public.question_payloads (updated_at);
