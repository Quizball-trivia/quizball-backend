-- The reconciler's owed-refund queue: once-only bundles paid twice and reduced-tier captures that never qualified,
-- re-checked for weeks in case a refund fails later. Partial index, normally empty. Only statement in its file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_refund_owed ON public.store_purchases (created_at) WHERE grant_result ? 'duplicateOf' OR tier_check->>'outcome' = 'refunded';
