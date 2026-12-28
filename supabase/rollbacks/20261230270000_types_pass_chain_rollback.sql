-- Before going back to a backend that does not know the kind: it could not read these rows. What agents said of puzzles that
-- did not get into the game is lost; the puzzles stay drafts, and those in the game stay. The wider rule may stay too.
DELETE FROM harness.type_drafts WHERE kind = 'pass_chain' AND state <> ALL('{published,undone}');
DELETE FROM harness.policies WHERE key = 'types.pass_chain';
