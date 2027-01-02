-- The Feedback Reader may be GPT when no Claude account has anything left. Nobody checks a recap afterwards, so no second maker is
-- missing. NOT BEFORE EVERY WORKER KNOWS IT (quizball-agents, feat/empty-account): an older one would take GPT as soon as Claude is
-- only busy, and would not take its tools away.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
UPDATE harness.agents
   SET alt_provider = 'codex', alt_model = 'gpt-6.3-astra', alt_effort = 'medium', updated_at = now(),
       fallback_accounts = CASE WHEN 'codex-1' = ANY (fallback_accounts) THEN fallback_accounts ELSE fallback_accounts || 'codex-1'::text END
 WHERE slug = 'feedback-reader' AND provider = 'claude' AND alt_provider IS NULL;
