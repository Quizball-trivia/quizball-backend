-- Activate after checkout and webhook workers support freeze_pack.
INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
VALUES ('s3_streak_freezes_3', 'chest', '{"en":"3 Streak Freezes"}', '{"en":"Protect your Sky Shot streak on three missed days."}',
  99, 'usd', '{"season":3,"chestId":"streak_freezes_3","coins":0,"contents":[],"reducedPriceCents":99}', false, 1102)
ON CONFLICT (slug) DO NOTHING;
