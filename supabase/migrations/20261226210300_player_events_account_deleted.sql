-- A finalized deletion tombstones the users row (nothing cascades), so its events are removed here.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.player_events_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  DELETE FROM analytics.player_events WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.player_events_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_player_events_on_account_deleted ON public.users;
CREATE TRIGGER trg_player_events_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.player_events_on_account_deleted();
