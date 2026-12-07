-- The next migration drops the old nickname index; refuse unless its replacement is built, valid and covers staged bots.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index index_row
    WHERE index_row.indexrelid = pg_catalog.to_regclass('public.uq_users_lower_nickname_reserved')
      AND index_row.indrelid = pg_catalog.to_regclass('public.users')
      AND index_row.indisunique
      AND index_row.indisvalid
      AND index_row.indisready
      AND pg_catalog.pg_get_expr(index_row.indpred, index_row.indrelid) LIKE '%staged%'
  ) THEN
    RAISE EXCEPTION 'uq_users_lower_nickname_reserved is missing or invalid; not dropping uq_users_lower_nickname_claimable';
  END IF;
END;
$$;
