SET LOCAL lock_timeout = '3s';

-- NULL: counted before this column, so under the old names; the next round counts the fortnight again.
ALTER TABLE harness.maker_cost_days ADD COLUMN check_cents numeric;
COMMENT ON COLUMN harness.maker_cost_days.check_cents IS 'Part of list_cents spent checking what is already in the game; these checks publish nothing';
