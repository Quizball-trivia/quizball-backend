-- Undoes 20261231320000_fact_days.sql. Only after the server that reads the table is gone.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key IN ('hurt.most', 'hurt.darts501', 'hurt.pistas_orders');
UPDATE harness.policies SET note = 'Stored days with an old mistake: true makes up to three a day again without anybody asking.' WHERE key = 'hurt.auto';
DROP TABLE IF EXISTS harness.fact_days;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231320000';
  END IF;
END $$;
COMMIT;
