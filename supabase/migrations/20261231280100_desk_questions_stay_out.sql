-- A desk question (harness.local_desk_questions) gets into the question bank only when it is ready, nobody has taken it out,
-- and the owner has switched its country on. Whoever writes the row, an old worker included, meets this rule. When the
-- country is switched off again, its questions leave the game in the same step.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION harness.local_country_on(p_country text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT count(*) = 2 FROM harness.policies WHERE key IN ('local-content.on', 'local-content.market.' || p_country || '.on') AND value = 'true'::jsonb
$$;

CREATE FUNCTION harness.local_desk_question_stays_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM harness.local_desk_questions d WHERE d.id = NEW.id AND NOT (
       d.state = 'ready' AND harness.local_country_on(d.country)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_cards c WHERE c.question_id = d.id AND c.out_at IS NOT NULL))) THEN
    RAISE EXCEPTION 'Question % is a local one whose country is not switched on, or it is not ready', NEW.id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
-- Taking a question out of the game is always allowed.
CREATE TRIGGER local_desk_question_stays_out BEFORE INSERT OR UPDATE OF id, status ON public.questions
  FOR EACH ROW WHEN (NEW.status <> 'archived') EXECUTE FUNCTION harness.local_desk_question_stays_out();

CREATE FUNCTION harness.local_country_off() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.questions q SET status = 'archived' FROM harness.local_desk_questions d
   WHERE q.id = d.id AND q.status <> 'archived' AND NOT harness.local_country_on(d.country);
  RETURN NULL;
END $$;
CREATE TRIGGER local_country_off AFTER UPDATE OF key, value ON harness.policies
  FOR EACH ROW WHEN (OLD.key LIKE 'local-content.%' AND OLD.value = 'true'::jsonb) EXECUTE FUNCTION harness.local_country_off();
CREATE TRIGGER local_country_gone AFTER DELETE ON harness.policies
  FOR EACH ROW WHEN (OLD.key LIKE 'local-content.%' AND OLD.value = 'true'::jsonb) EXECUTE FUNCTION harness.local_country_off();

REVOKE ALL ON FUNCTION harness.local_country_on(text), harness.local_desk_question_stays_out(), harness.local_country_off() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_country_on(text) TO service_role;
