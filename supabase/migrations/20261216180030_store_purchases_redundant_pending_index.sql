-- Restores whose redundant Auction pack purchases are still to be marked and refunded (the reconciler's queue).
-- Partial index, normally empty. Only statement in its file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_redundant_pending ON public.store_purchases (id) WHERE clawback ? 'redundantPending';
