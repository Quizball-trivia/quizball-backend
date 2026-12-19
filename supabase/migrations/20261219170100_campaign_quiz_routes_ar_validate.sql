SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.campaign_quiz_routes VALIDATE CONSTRAINT chk_campaign_quiz_route_slug;
