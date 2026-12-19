-- Old Arabic page URLs can answer 301/410 too, as campaign_quiz_slugs already allows them.
-- NOT VALID keeps the exclusive lock short; the next migration validates under a weaker one.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.campaign_quiz_routes
  DROP CONSTRAINT chk_campaign_quiz_route_slug,
  ADD CONSTRAINT chk_campaign_quiz_route_slug CHECK (
    old_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    OR old_slug COLLATE "C" ~ '^[ء-غف-ي0-9]+(?:-[ء-غف-ي0-9]+)*$'
  ) NOT VALID;
