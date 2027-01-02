-- A card of the local desk shows its question as it is now, whoever changed it: a person in the CMS, a repair, a script. The new
-- text waits for a person again (harness.local_item_open).
-- Locks: public.questions and public.question_payloads SHARE ROW EXCLUSIVE, for the moment it takes to write the trigger down.
-- Players read on; writes wait. It gives up after two seconds and is run again. Afterwards it costs a change of a question's
-- words one look by index, and any other change nothing.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION harness.local_card_follows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'questions' THEN v_id := NEW.id; ELSE v_id := NEW.question_id; END IF;
  UPDATE harness.local_desk_cards c SET preview_en = t.en, preview_ka = t.ka, updated_at = now()
    FROM (SELECT harness.local_card_text(q.prompt, p.payload, 'en') AS en, harness.local_card_text(q.prompt, p.payload, 'ka') AS ka
            FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = v_id) AS t
   WHERE c.challenge_type IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown') AND c.question_id = v_id AND (c.preview_en <> t.en OR c.preview_ka <> t.ka);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- A change of a question never fails for its card. An old card opens nothing: what counts is the question itself.
  RAISE WARNING 'The card of question % still shows its old text: %', v_id, SQLERRM;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harness.local_card_follows() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER local_card_follows AFTER UPDATE OF prompt ON public.questions
  FOR EACH ROW WHEN (OLD.prompt IS DISTINCT FROM NEW.prompt) EXECUTE FUNCTION harness.local_card_follows();
CREATE TRIGGER local_card_follows AFTER UPDATE OF payload ON public.question_payloads
  FOR EACH ROW WHEN (OLD.payload IS DISTINCT FROM NEW.payload) EXECUTE FUNCTION harness.local_card_follows();
