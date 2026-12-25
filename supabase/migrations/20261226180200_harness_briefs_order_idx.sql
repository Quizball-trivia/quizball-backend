-- migrate:no-transaction
-- The briefs of one order, and the orders of one country (HQ → Content → Countries).
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_briefs_order ON harness.briefs (market, created_at DESC) WHERE order_id IS NOT NULL;
