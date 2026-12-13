-- The refill stood still from 2026-12-12 22:00 GE; one immediate top-up lets players at 0 play ranked without
-- waiting for the next slot. A single +1 (capped at 5 as always), not the missed slots. Kept apart from
-- 20261213120000 so rolling that one back and forward again does not pay it twice.
SELECT public.refill_tickets_global();
