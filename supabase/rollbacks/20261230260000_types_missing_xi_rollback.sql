-- Before going back to a backend that does not know the kind: it could not read these rows. What agents said of line-ups that
-- did not get into the game is lost; the line-ups stay drafts, and those in the game stay. The wider rule may stay too.
DELETE FROM harness.type_drafts WHERE kind = 'missing_xi' AND state <> ALL('{published,undone}');
DELETE FROM harness.policies WHERE key = 'types.missing_xi';
