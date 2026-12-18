-- Squad Spin in Arabic: nullable criterion labels, read
-- with an English fallback until backfilled. The checks are validated in the next migration, under a weaker lock.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.squad_spin_criteria
  ADD COLUMN IF NOT EXISTS label_ar text,
  DROP CONSTRAINT IF EXISTS squad_spin_criteria_label_ar_check,
  ADD CONSTRAINT squad_spin_criteria_label_ar_check
    CHECK (label_ar IS NULL OR length(label_ar) BETWEEN 1 AND 160) NOT VALID;

ALTER TABLE public.squad_spin_players
  ADD COLUMN IF NOT EXISTS name_ar text,
  DROP CONSTRAINT IF EXISTS squad_spin_players_name_ar_check,
  ADD CONSTRAINT squad_spin_players_name_ar_check
    CHECK (name_ar IS NULL OR length(name_ar) BETWEEN 1 AND 160) NOT VALID;
