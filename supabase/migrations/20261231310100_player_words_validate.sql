-- Reads the rows of harness.report_items once, without keeping anybody from reading them (20261231310000).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- What a person had settled before anybody read words stays settled, whatever opens the item later.
UPDATE harness.report_items SET covered_until = decided_at, covered_by = decided_by WHERE decided_by IS NOT NULL AND decided_at IS NOT NULL AND covered_until IS NULL;
ALTER TABLE harness.report_items VALIDATE CONSTRAINT report_items_out_why, VALIDATE CONSTRAINT report_items_covered;
