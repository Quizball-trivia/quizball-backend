-- migrate:no-transaction
-- What the broken job of a stuck question was told.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_item ON harness.jobs (item_id) WHERE item_id IS NOT NULL;
