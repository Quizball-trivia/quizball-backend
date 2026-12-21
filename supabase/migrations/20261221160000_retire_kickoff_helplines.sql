-- Kick Off (zone_match) helplines are removed (owner 2026-12-21): the helplines and helpline packs go off sale. The
-- rows, owned inventory and the spend ledger stay (history); no code reads, sells or grants them any more.
CREATE TABLE IF NOT EXISTS public.helpline_removal_2026_12_21_products (
  product_id uuid PRIMARY KEY,
  slug text NOT NULL,
  deactivated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.helpline_removal_2026_12_21_products ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.helpline_removal_2026_12_21_products FROM PUBLIC, anon, authenticated;

-- What a rollback would switch back on: exactly the products that were on sale now.
INSERT INTO public.helpline_removal_2026_12_21_products (product_id, slug)
SELECT id, slug FROM public.store_products WHERE type IN ('helpline', 'helpline_pack') AND is_active
ON CONFLICT (product_id) DO NOTHING;

UPDATE public.store_products p SET is_active = false
FROM public.helpline_removal_2026_12_21_products r
WHERE p.id = r.product_id AND p.is_active;
