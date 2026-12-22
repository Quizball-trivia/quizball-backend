-- Preserve historical decisions. Apply after disabling direct ranked approvals.
ALTER TABLE public.football_grid_live_checks
  DROP CONSTRAINT grid_ranked_source,
  ADD CONSTRAINT football_grid_live_checks_check2 CHECK (outcome <> 'accepted' OR policy <> 'ranked'
    OR COALESCE(searched AND verdict = 'yes' AND length(source_url) > 0, false)) NOT VALID,
  DROP COLUMN check_details;
