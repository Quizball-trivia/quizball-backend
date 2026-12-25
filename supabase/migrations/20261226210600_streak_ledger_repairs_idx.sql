-- The player-events worker reads streak repairs by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_streak_ledger_repairs ON public.streak_ledger (created_at) WHERE kind = 'repair';
