-- migrate:no-transaction
-- HQ → Content → Agents asks for the last day and the latest jobs of one agent.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_agent_finished ON harness.jobs (agent_slug, finished_at DESC) WHERE finished_at IS NOT NULL;
