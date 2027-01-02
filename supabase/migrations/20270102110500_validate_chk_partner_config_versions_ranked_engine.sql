-- A scan under a lock that lets reads and writes go on.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE public.partner_config_versions VALIDATE CONSTRAINT chk_partner_config_versions_ranked_engine;
