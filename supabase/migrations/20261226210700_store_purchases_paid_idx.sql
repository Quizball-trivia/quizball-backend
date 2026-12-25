-- The player-events worker reads real-money purchases by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_paid ON public.store_purchases (fulfilled_at) WHERE status = 'completed' AND currency <> 'coins';
