-- The wider rule may stay: nothing takes a puzzle without this switch and the code that reads it.
DELETE FROM harness.policies WHERE key = 'types.pass_chain';
