-- The owed-refund queue as the reconciler reads it now (also nothingLeft charges and redundant Auction pack purchases),
-- so its partial index matches the query. Partial index, normally empty. Only statement in its file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_store_purchases_refund_owed_v2 ON public.store_purchases (created_at) WHERE grant_result ? 'duplicateOf' OR grant_result ? 'redundantOf' OR grant_result @> '{"nothingLeft":true}' OR tier_check->>'outcome' = 'refunded';
