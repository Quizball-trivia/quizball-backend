-- Reads the rows of harness.report_items once, without keeping anybody from writing them (20261231310000).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE harness.report_items VALIDATE CONSTRAINT report_items_out_why;
