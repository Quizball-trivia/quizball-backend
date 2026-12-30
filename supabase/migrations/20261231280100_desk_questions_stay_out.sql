-- No desk question (harness.local_desk_questions) ever gets into the question bank, whatever the switches say: from there it
-- would go to everybody. Whoever writes the row, an old worker or a person included, meets this rule. Players get a desk
-- question in one way only, the draw of 20261231290000.
-- public.questions is what the game reads: rather give up and be run again than let players queue behind this.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION harness.local_desk_question_stays_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM harness.local_desk_questions d WHERE d.id = NEW.id) THEN
    RAISE EXCEPTION 'Question % is one of the local desk and stays out of the question bank', NEW.id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER local_desk_question_stays_out BEFORE INSERT OR UPDATE OF id, status ON public.questions
  FOR EACH ROW EXECUTE FUNCTION harness.local_desk_question_stays_out();

REVOKE ALL ON FUNCTION harness.local_desk_question_stays_out() FROM PUBLIC, anon, authenticated;
