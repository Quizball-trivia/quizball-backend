-- Undo of 20261231391400. What was written down stays: without it a season that was played under another word would be added up wrongly.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DROP TRIGGER IF EXISTS cup_word_of_a_season ON harness.policies;
DROP FUNCTION IF EXISTS harness.cup_word_of_a_season();
