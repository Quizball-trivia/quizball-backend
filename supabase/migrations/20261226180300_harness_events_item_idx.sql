-- migrate:no-transaction
-- How often HQ sent a stuck question through its broken step again: counted per question on every look at the page.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_events_item ON harness.events (item_id) WHERE item_id IS NOT NULL;
