-- Georgian criterion labels may be backfilled like every other language: label_ka was the one locale column the
-- append-only guard still froze, and clubs were stored there in Latin letters.
CREATE OR REPLACE FUNCTION public.football_grid_reject_mutation_except_locale_labels()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  locales constant text[] := ARRAY['label_ka', 'label_es', 'label_tr', 'label_ru', 'label_pt', 'label_de', 'label_fr', 'label_el', 'label_it', 'label_id', 'label_ar'];
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - locales) = (to_jsonb(OLD) - locales) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'published football grid content is append-only';
END;
$$;
