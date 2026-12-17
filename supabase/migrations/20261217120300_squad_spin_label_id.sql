-- Squad Spin in Indonesian: nullable criterion labels, read
-- with an English fallback until backfilled. The checks are validated in the next migration, under a weaker lock.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.squad_spin_criteria
  ADD COLUMN IF NOT EXISTS label_id text,
  DROP CONSTRAINT IF EXISTS squad_spin_criteria_label_id_check,
  ADD CONSTRAINT squad_spin_criteria_label_id_check
    CHECK (label_id IS NULL OR length(label_id) BETWEEN 1 AND 160) NOT VALID;
