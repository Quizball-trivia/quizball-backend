-- A scan under a lock that lets reads and writes go on.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE public.partner_ranked_entries VALIDATE CONSTRAINT chk_partner_ranked_entries_match;
