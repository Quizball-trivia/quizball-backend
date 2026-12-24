-- A finalized account deletion keeps the users row (anonymized), so nothing cascades: what the phone sent stays for the
-- crash counts, but no longer says whose it was. A trigger of its own, like trg_rank_layer_on_account_deleted.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.app_telemetry_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE analytics.app_sessions SET user_id = NULL WHERE user_id = NEW.id;
  UPDATE analytics.app_problems SET user_id = NULL WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.app_telemetry_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_app_telemetry_on_account_deleted ON public.users;
CREATE TRIGGER trg_app_telemetry_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.app_telemetry_on_account_deleted();
