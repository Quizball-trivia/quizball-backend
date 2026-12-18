-- Draw from the eligible IDs without visiting every translated question.
-- Difficulty is needed for the seeded Stat Sniper papers.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_questions_daily_candidates
  ON public.questions (type, category_id, id) INCLUDE (difficulty)
  WHERE status = 'published' AND visibility = 'public' AND ranked_eligible = true;
