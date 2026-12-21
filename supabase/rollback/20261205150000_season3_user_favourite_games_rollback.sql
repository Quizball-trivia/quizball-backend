-- Rollback for 20261205150000_season3_user_favourite_games.sql. An application rollback does NOT need this: an older
-- build never reads the tables. Signed-in favourites are saved only here (browser storage is the guest path), so this
-- refuses while any member has a saved list; remove the schema only when those lists are not wanted back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE saved boolean;
BEGIN
  -- Locked before the checks: a first save cannot commit between the check and the drop. (Dynamic SQL: a statement
  -- naming a table that is already gone would fail to plan.)
  IF to_regclass('public.user_favourite_lists') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.user_favourite_lists IN ACCESS EXCLUSIVE MODE';
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.user_favourite_lists)' INTO saved;
    IF saved THEN RAISE EXCEPTION 'members have saved favourite lists; not dropped'; END IF;
  END IF;
  IF to_regclass('public.user_favourite_games') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.user_favourite_games IN ACCESS EXCLUSIVE MODE';
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.user_favourite_games)' INTO saved;
    IF saved THEN RAISE EXCEPTION 'members have saved favourite games; not dropped'; END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS public.user_favourite_games;
DROP TABLE IF EXISTS public.user_favourite_lists;
COMMIT;
