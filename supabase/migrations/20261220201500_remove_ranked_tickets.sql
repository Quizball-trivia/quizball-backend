-- Ranked tickets and ticket packs are removed (owner 2026-12-20). Phase 1: stop the refill and switch the packs off.
-- Columns, tables and functions stay until a later contract migration, so this release can still be rolled back.
CREATE TABLE IF NOT EXISTS public.ticket_removal_2026_12_20_products (
  product_id uuid PRIMARY KEY,
  slug text NOT NULL,
  deactivated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ticket_removal_2026_12_20_products ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ticket_removal_2026_12_20_products FROM PUBLIC, anon, authenticated;

-- What the rollback switches back on: exactly the packs that were active now.
INSERT INTO public.ticket_removal_2026_12_20_products (product_id, slug)
SELECT id, slug FROM public.store_products WHERE type = 'ticket_pack' AND is_active
ON CONFLICT (product_id) DO NOTHING;

UPDATE public.store_products p SET is_active = false
FROM public.ticket_removal_2026_12_20_products r
WHERE p.id = r.product_id AND p.is_active;

DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      PERFORM cron.unschedule('refill-tickets-every-4h');
    END IF;
  END IF;
END;
$$;
