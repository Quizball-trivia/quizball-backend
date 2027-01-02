ALTER TABLE harness.maker_cost_days ADD COLUMN check_cents numeric NOT NULL DEFAULT 0;
COMMENT ON COLUMN harness.maker_cost_days.check_cents IS 'Part of list_cents spent checking what is already in the game; these checks publish nothing';
