-- After the code went back. The old code rewrites the fortnight under its old names by itself in the next night (01:00 to 08:00 Georgia time);
-- taking yesterday's mark away makes it do so even if today's count already ran.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.maker_cost_days DROP COLUMN check_cents;
UPDATE harness.maker_cost_days SET counted = false WHERE game LIKE 'accounts-%' AND day = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 1;
COMMIT;
