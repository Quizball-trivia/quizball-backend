-- The reconciler's queue of reversals waiting on fulfilment. Partial index, normally empty. Only statement in its file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_reversal_due ON public.store_purchases (reversal_due_at) WHERE reversal_due_at IS NOT NULL;
