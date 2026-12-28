-- No question goes to the players with two answers that read the same in one language ("The Crabs" and "The Lobsters"
-- both became "Die Krabben": who knows the right one can still lose). Every maker, repair, load and person passes here:
-- a question that is published, or a published one whose options change, is refused (publishing is looked at when the
-- save is over: the CMS writes the status first and the corrected options after); a room game's item stays off, as
-- with room_pool_zone_prompt_once, so that one item does not stop a load. Only a new clash counts: one that is live
-- already can still be corrected step by step.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- All three tables or none, for ten seconds: some saves write the question first, others its options first, and a wait
-- with one table in hand would end one of the two.
DO $$ BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      LOCK TABLE public.questions, public.question_payloads, public.room_pool IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'Somebody is still saving questions: nothing was changed, run this again' USING ERRCODE = 'lock_not_available';
END $$;

-- readsAs() of src/modules/questions/same-options.ts, sign for sign.
CREATE FUNCTION public.option_reads_as(p text, lang text) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v text := regexp_replace(regexp_replace(translate(p, U&'\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06f0\06f1\06f2\06f3\06f4\06f5\06f6\06f7\06f8\06f9\ff10\ff11\ff12\ff13\ff14\ff15\ff16\ff17\ff18\ff19', '012345678901234567890123456789'), '([0-9])(?=[\u00bc-\u00be\u2150-\u215e\u2189])', '\1 ', 'g'), '([0-9])(?=[\u00b2\u00b3\u00b9\u2070-\u2079\u2080-\u2089])', '\1¶', 'g');
  exact boolean;
  signs constant text := '[\s!"&''()*,./:;?@\[\\\]^_`{|}~\u00a1\u00a7\u00ab\u00b7\u00bb\u00bf\u060c\u061b\u061f\u066b\u066c\u2000-\u206f\u3000-\u303f-]+';
  articles text := CASE lang
    WHEN 'en' THEN 'the|an|a' WHEN 'es' THEN 'el|la|los|las|una|un' WHEN 'pt' THEN 'os|as|o|a|uma|um' WHEN 'fr' THEN 'les|le|la|l|une|un|des'
    WHEN 'it' THEN 'il|lo|la|gli|le|i|l|una|uno|un' WHEN 'de' THEN 'der|die|das|den|dem|eine|einen|ein' WHEN 'el' THEN 'ο|η|το|οι|τα|τον|την|τη|τουσ|τισ|ενασ|εναν|μια|ενα' WHEN 'tr' THEN 'bir' END;
BEGIN
  v := replace(normalize(v, NFKD), U&'\feff', ' ');
  v := translate(lower(regexp_replace(v, '[\u00ad\u0300-\u036f\u0640\u064b-\u065f\u0670]', '', 'g')), 'øđðłıħŧς', 'oddlihtσ');
  v := replace(replace(replace(replace(v, 'æ', 'ae'), 'œ', 'oe'), 'ß', 'ss'), 'þ', 'th');
  v := regexp_replace(v, '^\s+|\s+$', '', 'g');
  exact := v ~ '[0-9]' OR length(regexp_replace(v, signs, '', 'g')) <= 2;
  IF exact THEN
    v := regexp_replace(regexp_replace(v, '[\u200b-\u200f\u2060]', '', 'g'), '[\u2010-\u2015\u2212]', '-', 'g');
    v := replace(v, U&'\2044', '/');
    v := regexp_replace(v, '(?<=[0-9])(?:\s+[-:]\s+|[-:]\s*)(?=[0-9])', '-', 'g');
    v := regexp_replace(v, '[,\u066b](?=[0-9])', '.', 'g');
    v := regexp_replace(v, '(?<![0-9])["''`!?\u00a1\u00ab\u00bb\u00bf\u2018-\u201f](?![0-9])', '', 'g');
    v := regexp_replace(v, '(?<=[0-9])\s+(?=-?[.]?[0-9])', '¸', 'g');
    v := regexp_replace(v, '\s+', ' ', 'g');
  ELSE
    v := regexp_replace(regexp_replace(v, '^(\S)\.\s*', '\1'), signs, ' ', 'g');
  END IF;
  v := regexp_replace(v, '^\s+|\s+$', '', 'g');
  IF exact AND v ~ '^\S ' THEN NULL;
  ELSIF lang = 'ar' THEN v := regexp_replace(v, '^ال(?=\S{2})', '');
  ELSIF articles IS NOT NULL THEN v := regexp_replace(v, '^(?:' || articles || ') (?=\S)', '');
  END IF;
  -- (Signs alone are read as they stand.)
  RETURN coalesce(nullif(regexp_replace(v, '\s', '', 'g'), ''), regexp_replace(normalize(p, NFKD), '[\s\ufeff]', '', 'g'));
END;
$$;

-- Every list of options anywhere in a payload (a room game's day holds several): what two of them read as, and the words
-- with their English: "de: Die Krabben (The Crabs / The Lobsters)".
CREATE FUNCTION public.option_clashes(payload jsonb) RETURNS TABLE (key text, size bigint, said text)
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.key, sum(c.size)::bigint, min(c.said) FROM (
    SELECT s.lang || ':' || s.reads AS key, count(*) AS size,
           s.lang || ': ' || min(s.shown) || CASE WHEN s.lang = 'en' THEN '' ELSE coalesce(' (' || string_agg(s.en, ' / ' ORDER BY s.en) || ')', '') END AS said
      FROM jsonb_path_query(payload, 'strict $.**.options ? (@.type() == "array")') WITH ORDINALITY l(options, nr),
           -- { text: { en: … } }, { label: { en: … } } or the texts themselves.
           LATERAL (SELECT jsonb_agg(CASE WHEN jsonb_typeof(o -> 'text') = 'object' THEN o -> 'text' WHEN jsonb_typeof(o -> 'label') = 'object' THEN o -> 'label' WHEN jsonb_typeof(o) = 'object' AND NOT jsonb_path_exists(o, '$.keyvalue() ? (!(@.key like_regex "^([a-z]{2}|#)$"))', '{}', true) THEN o ELSE '{}' END) AS list FROM jsonb_array_elements(l.options) o) t,
           LATERAL (SELECT DISTINCT k AS lang FROM jsonb_array_elements(t.list) o, jsonb_object_keys(o) k WHERE k ~ '^[a-z]{2}$') g,
           -- What the games show: the English where a language is missing.
           LATERAL (SELECT btrim(coalesce(CASE WHEN jsonb_typeof(o -> g.lang) = 'string' AND public.option_reads_as(o ->> g.lang, g.lang) <> '' THEN o ->> g.lang END, CASE WHEN jsonb_typeof(o -> 'en') = 'string' THEN o ->> 'en' END, '')) AS shown, nullif(btrim(o ->> 'en'), '') AS en FROM jsonb_array_elements(t.list) o) w,
           LATERAL (SELECT g.lang, w.shown, w.en, public.option_reads_as(w.shown, g.lang) AS reads) s
     WHERE s.reads <> ''
     GROUP BY l.nr, s.lang, s.reads
    HAVING count(*) > 1) c GROUP BY c.key ORDER BY c.key
$$;

CREATE FUNCTION public.options_read_apart() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  now_ jsonb;
  before_ jsonb;
  same text[];
BEGIN
  IF TG_TABLE_NAME = 'room_pool' THEN
    now_ := NEW.payload;
    IF TG_OP = 'UPDATE' THEN before_ := CASE WHEN OLD.enabled THEN OLD.payload END;
    -- (An "insert or update" comes here as an insert first.)
    ELSE SELECT r.payload INTO before_ FROM room_pool r WHERE r.game = NEW.game AND r.item_id = NEW.item_id AND r.enabled; END IF;
  ELSIF TG_TABLE_NAME = 'questions' THEN
    -- Waits for somebody who is writing the options at this moment and saw it unpublished: nobody checked those.
    SELECT p.payload INTO now_ FROM question_payloads p JOIN questions q ON q.id = p.question_id WHERE q.id = NEW.id AND q.status = 'published' FOR SHARE OF p;
    IF now_ IS NULL THEN RETURN NEW; END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM questions q WHERE q.id = NEW.question_id AND q.status = 'published') THEN RETURN NEW; END IF;
    now_ := NEW.payload;
    SELECT p.payload INTO before_ FROM question_payloads p WHERE p.question_id = NEW.question_id;
  END IF;
  same := ARRAY(SELECT c.said FROM option_clashes(now_) c WHERE NOT EXISTS (SELECT 1 FROM option_clashes(before_) b WHERE b.key = c.key AND b.size >= c.size) ORDER BY c.said);
  IF same = '{}' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'room_pool' THEN
    RAISE WARNING 'Two answers read the same, % % stays off: %', NEW.game, NEW.item_id, array_to_string(same, '; ');
    NEW.enabled := false;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Two answers read the same: %', array_to_string(same, '; ')
    USING ERRCODE = 'check_violation', DETAIL = 'question ' || coalesce(to_jsonb(NEW) ->> 'question_id', to_jsonb(NEW) ->> 'id');
END;
$$;
REVOKE ALL ON FUNCTION public.options_read_apart(), public.option_clashes(jsonb), public.option_reads_as(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.option_clashes(jsonb), public.option_reads_as(text, text) TO service_role;

-- A database that lowers only a to z would read two texts apart that the code reads the same.
DO $$ BEGIN
  IF public.option_reads_as('ÉИΣıŞØ', 'tr') <> 'eиσiso' THEN RAISE EXCEPTION 'lower() of this database leaves letters outside a to z as they are'; END IF;
END $$;

CREATE TRIGGER question_payloads_options_read_apart BEFORE INSERT OR UPDATE OF payload ON public.question_payloads
  FOR EACH ROW EXECUTE FUNCTION public.options_read_apart();
CREATE CONSTRAINT TRIGGER questions_options_read_apart AFTER UPDATE OF status ON public.questions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'published' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.options_read_apart();
CREATE TRIGGER room_pool_options_read_apart_insert BEFORE INSERT ON public.room_pool
  FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION public.options_read_apart();
CREATE TRIGGER room_pool_options_read_apart_update BEFORE UPDATE OF enabled, payload ON public.room_pool
  FOR EACH ROW WHEN (NEW.enabled AND (NOT OLD.enabled OR OLD.payload IS DISTINCT FROM NEW.payload)) EXECUTE FUNCTION public.options_read_apart();
