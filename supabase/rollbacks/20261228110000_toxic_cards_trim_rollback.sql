-- Puts the 12 dropped celebrations back on sale and in the pack (after the ones that stayed). What was equipped is not restored.
DO $$
DECLARE
  gone text[] := ARRAY[
    'toxic_moment_pramexit', 'toxic_moment_moneyrain', 'toxic_moment_emptypockets', 'toxic_moment_hammertime',
    'toxic_moment_benchdance', 'toxic_moment_alarmclock', 'toxic_moment_trophytease', 'toxic_moment_podiumkick',
    'toxic_moment_slowclap', 'toxic_moment_duncecap', 'toxic_moment_caught', 'toxic_moment_spraypaint'];
BEGIN
  UPDATE public.store_products SET is_active = true WHERE slug = ANY(gone);
  UPDATE public.store_products
  SET metadata = jsonb_set(metadata, '{contents}', (metadata->'contents') || (SELECT jsonb_agg(jsonb_build_object('slug', slug, 'quantity', 1)) FROM unnest(gone) AS slug)),
      description = (SELECT jsonb_object_agg(key, regexp_replace(value, '17', '29')) FROM jsonb_each_text(description))
  WHERE slug = 's3_toxic_cards' AND jsonb_array_length(metadata->'contents') = 21;
END $$;
