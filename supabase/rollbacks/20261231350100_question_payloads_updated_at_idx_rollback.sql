-- Undoes 20261231350100_question_payloads_updated_at_idx.sql. Not in a transaction. The round only gets slower without it.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_question_payloads_updated_at;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231350100';
