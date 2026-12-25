-- Undoes 20261226120000_football_grid_claims_alias_idx.sql. Not inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS public.football_grid_claims_accepted_alias_idx;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261226120000';
