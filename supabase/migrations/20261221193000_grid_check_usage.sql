-- Preserve the web-source requirement except for a traceable match sheet.
ALTER TABLE public.football_grid_live_checks
  ADD COLUMN check_details jsonb,
  DROP CONSTRAINT football_grid_live_checks_check2,
  ADD CONSTRAINT grid_ranked_source CHECK (
    outcome <> 'accepted' OR policy <> 'ranked' OR COALESCE(
      verdict = 'yes' AND ((searched AND length(source_url) > 0)
        OR (model = 'career' AND NOT searched AND check_details->>'route' = 'appearance'
          AND source_url ~ '^https://www[.]transfermarkt[.]com/spielbericht/index/spielbericht/[1-9][0-9]*$')), false)
  );
