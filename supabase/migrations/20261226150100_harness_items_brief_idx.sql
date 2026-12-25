-- migrate:no-transaction
-- The questions one order for questions brought (HQ → Content → Agents).
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_items_brief ON harness.items (brief_id) WHERE brief_id IS NOT NULL;
