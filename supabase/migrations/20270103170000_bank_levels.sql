INSERT INTO harness.policies (key, value, note) VALUES
  ('labels.stat_sniper', 'false', 'Closest Wins. At midnight UTC change up to five bank levels from member answers.'),
  ('labels.missing_xi', 'false', 'Missing XI. At midnight UTC change up to five bank levels from member answers.')
ON CONFLICT (key) DO NOTHING;

-- One command disables the game and restores the start of each uninterrupted series of label changes.
-- Skip any subsequent edit, even one leaving the same difficulty. Keep the original audit.
CREATE FUNCTION harness.undo_daily_levels(kind text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  daily text := CASE kind WHEN 'stat_sniper' THEN 'statSniper' WHEN 'missing_xi' THEN 'missingXi' END;
  n int;
BEGIN
  IF daily IS NULL THEN RAISE EXCEPTION 'Unknown daily type'; END IF;
  UPDATE harness.policies SET value = 'false' WHERE key = 'labels.' || kind;
  WITH latest AS (
    SELECT DISTINCT ON (question_id) question_id, at, now, question_was
    FROM harness.label_changes WHERE game = daily ORDER BY question_id, id DESC
  ), unchanged AS (
    SELECT q.id, l.question_was FROM latest l JOIN public.questions q ON q.id = l.question_id
    JOIN public.question_payloads qp ON qp.question_id = q.id
    WHERE q.type = kind AND q.difficulty = l.now AND q.updated_at = l.at AND qp.updated_at <= l.at
      AND NOT EXISTS (SELECT 1 FROM public.campaign_quiz_questions c WHERE c.question_id=q.id)
      AND NOT EXISTS (SELECT 1 FROM public.campaign_quiz_manual_questions m WHERE m.question_id=q.id)
    ORDER BY q.id FOR NO KEY UPDATE OF q, qp NOWAIT
  )
  UPDATE public.questions q SET difficulty = u.question_was FROM unchanged u WHERE q.id=u.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION harness.undo_daily_levels(text) FROM PUBLIC;
