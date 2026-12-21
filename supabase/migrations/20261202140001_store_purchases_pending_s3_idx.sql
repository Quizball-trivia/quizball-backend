-- The reconciler's queue (store/real-money.reconcile.ts): Season 3 checkouts still pending. Tiny partial index (empty
-- while nothing is pending). Only statement in its file: CONCURRENTLY runs outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_pending_s3 ON public.store_purchases (created_at) WHERE status = 'pending' AND grant_quote IS NOT NULL;
