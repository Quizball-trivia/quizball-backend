-- Keep the existing four-hour schedule. Grant one free ticket up to three. The database also bounds grants,
-- refunds and new accounts, including writers outside the ranked service.
ALTER TABLE public.users ALTER COLUMN tickets SET DEFAULT 3;
UPDATE public.users SET tickets = 3, tickets_refill_started_at = NULL WHERE tickets > 3;
ALTER TABLE public.users
  DROP CONSTRAINT IF EXISTS users_tickets_max_check,
  ADD CONSTRAINT users_tickets_max_check CHECK (tickets <= 3);

UPDATE public.store_products SET is_active = false
WHERE type = 'ticket_pack' AND lower(currency) = 'coins' AND is_active;

CREATE OR REPLACE FUNCTION public.refill_tickets_global()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  refilled_count integer;
BEGIN
  UPDATE public.users
  SET tickets = tickets + 1, updated_at = now()
  WHERE tickets < 3
    AND is_ai = false
    AND is_guest = false
    AND partner_slug IS NULL
    AND role <> 'partner_staff'
    AND is_deleted = false
    AND deleted_at IS NULL
    AND pending_deletion_at IS NULL;
  GET DIAGNOSTICS refilled_count = ROW_COUNT;
  RETURN refilled_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.refill_tickets_global() FROM PUBLIC, anon, authenticated;
