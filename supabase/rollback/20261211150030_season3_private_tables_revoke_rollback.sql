-- Rollback of 20261211150030_season3_private_tables_revoke.sql: nothing is restored on purpose (granting client roles
-- on private tables would only widen access). Kept so every migration has a rollback.
SELECT 1;
