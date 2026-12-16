-- migrate:no-transaction
-- The existing four-hour job calls this function. Switch it first so refills
-- during the backfill cannot restore the old maximum. Each step is retryable.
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

UPDATE public.store_products SET is_active = false
WHERE type = 'ticket_pack' AND lower(currency) = 'coins' AND is_active;

-- Preserve pre-cap balances for reconciliation. No client access.
CREATE TABLE IF NOT EXISTS public.ranked_ticket_cap_history (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  previous_tickets integer NOT NULL CHECK (previous_tickets > 3),
  capped_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ranked_ticket_cap_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ranked_ticket_cap_history FROM PUBLIC, anon, authenticated;

-- Avoid retaining an exclusive DDL lock across the balance rewrite or validation.
ALTER TABLE public.users ALTER COLUMN tickets SET DEFAULT 3;
WITH over_cap AS (
  SELECT id, tickets FROM public.users WHERE tickets > 3 FOR UPDATE
), capped AS (
  UPDATE public.users u SET tickets = 3, tickets_refill_started_at = NULL
  FROM over_cap WHERE u.id = over_cap.id RETURNING u.id, over_cap.tickets
)
INSERT INTO public.ranked_ticket_cap_history (user_id, previous_tickets)
SELECT id, tickets FROM capped ON CONFLICT (user_id) DO NOTHING;
ALTER TABLE public.users
  DROP CONSTRAINT IF EXISTS users_tickets_max_check,
  ADD CONSTRAINT users_tickets_max_check CHECK (tickets <= 3) NOT VALID;

-- Catch any grants racing the backfill before the new constraint took effect.
WITH over_cap AS (
  SELECT id, tickets FROM public.users WHERE tickets > 3 FOR UPDATE
), capped AS (
  UPDATE public.users u SET tickets = 3, tickets_refill_started_at = NULL
  FROM over_cap WHERE u.id = over_cap.id RETURNING u.id, over_cap.tickets
)
INSERT INTO public.ranked_ticket_cap_history (user_id, previous_tickets)
SELECT id, tickets FROM capped ON CONFLICT (user_id) DO NOTHING;
ALTER TABLE public.users VALIDATE CONSTRAINT users_tickets_max_check;
