-- Squad Spin in Italian: nullable criterion labels, read
-- with an English fallback until backfilled. The checks are validated in the next migration, under a weaker lock.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.squad_spin_criteria
  ADD COLUMN IF NOT EXISTS label_it text,
  DROP CONSTRAINT IF EXISTS squad_spin_criteria_label_it_check,
  ADD CONSTRAINT squad_spin_criteria_label_it_check
    CHECK (label_it IS NULL OR length(label_it) BETWEEN 1 AND 160) NOT VALID;
