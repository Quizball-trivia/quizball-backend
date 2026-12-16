-- Suggested replies to investors (HQ, straight to prod). Owner decision, 16 Dec 2026: when an investor answers, the
-- Reply Reader writes a suggested reply. A founder sends it, edits it first, or refuses it in HQ → Investors; only
-- what a founder approved, word for word, goes out (from their Gmail, in the same thread).
--   outreach_drafts     one suggestion per answer, and what was decided about it.

ALTER TABLE harness.outreach_messages
  ADD COLUMN reply_kind text CHECK (reply_kind IN ('interested', 'question', 'declined', 'not_now', 'auto_reply', 'bounce', 'other'));
-- answer: our reply to something they wrote, approved by a founder.
ALTER TABLE harness.outreach_messages DROP CONSTRAINT IF EXISTS outreach_messages_kind_check;
ALTER TABLE harness.outreach_messages ADD CONSTRAINT outreach_messages_kind_check CHECK (kind IN ('first', 'follow_up', 'reply', 'answer'));
-- Answers read before this existed: a person wrote it when the investor is marked so and it is their only one (with
-- several, one may be an out-of-office: those stay unmarked and get no suggestion).
UPDATE harness.outreach_messages m
   SET reply_kind = CASE i.status WHEN 'interested' THEN 'interested' WHEN 'declined' THEN 'declined' ELSE 'other' END
  FROM harness.investors i
 WHERE i.id = m.investor_id AND m.direction = 'in' AND m.read_at IS NOT NULL AND i.last_reply_at IS NOT NULL
   AND i.status IN ('interested', 'declined', 'replied')
   AND NOT EXISTS (SELECT 1 FROM harness.outreach_messages o WHERE o.investor_id = m.investor_id AND o.direction = 'in' AND o.id <> m.id);

CREATE TABLE harness.outreach_drafts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  investor_id uuid NOT NULL REFERENCES harness.investors(id) ON DELETE CASCADE,
  -- The answer of theirs it replies to: one suggestion each.
  answers     uuid NOT NULL UNIQUE REFERENCES harness.outreach_messages(id) ON DELETE CASCADE,
  to_address  text NOT NULL CHECK (length(to_address) <= 254),
  cc          text[] NOT NULL DEFAULT '{}',
  subject     text NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  -- What goes out, and what the agent first suggested.
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  suggested   text NOT NULL,
  -- What a founder should know or do before sending it.
  needs       text[] NOT NULL DEFAULT '{}',
  -- waiting: for a founder · approved: on its way · sending: handed to Gmail · sent · refused: a founder said no
  -- · by_hand: a founder answered in Gmail · superseded: they wrote again, a newer suggestion replaced it
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'sending', 'sent', 'refused', 'by_hand', 'superseded')),
  decided_by  text,
  decided_at  timestamptz,
  message_id  uuid REFERENCES harness.outreach_messages(id) ON DELETE SET NULL,
  -- Why an approved reply came back instead of going out.
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.outreach_drafts ENABLE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX harness_outreach_one_open_draft ON harness.outreach_drafts (investor_id) WHERE status IN ('waiting', 'approved', 'sending');
CREATE INDEX harness_outreach_drafts_investor ON harness.outreach_drafts (investor_id, created_at DESC);

ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_kind;
ALTER TABLE harness.jobs
  ADD CONSTRAINT harness_jobs_kind CHECK (kind IN ('plan', 'make', 'fact_check', 'quality_judge', 'localize', 'locale_check', 'ask', 'show_check', 'game_plan', 'report', 'idea_plan', 'idea_scout', 'feedback_read', 'round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check', 'outreach_find', 'outreach_write', 'outreach_reply', 'outreach_form', 'outreach_draft', 'outreach_send'));

-- Who answered and has no suggested reply yet. A draft that failed every attempt is not tried again for that answer.
CREATE OR REPLACE FUNCTION harness.outreach_drafts_due()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = harness, pg_temp
AS $$
  SELECT i.id
    FROM harness.investors i
    CROSS JOIN LATERAL (
      SELECT m.id, m.read_at FROM harness.outreach_messages m
       WHERE m.investor_id = i.id AND m.direction = 'in' AND m.read_at IS NOT NULL
         AND m.reply_kind IN ('interested', 'question', 'other', 'declined', 'not_now')
       ORDER BY coalesce(m.sent_at, m.created_at) DESC LIMIT 1) m
   WHERE i.status NOT IN ('do_not_contact', 'bounced')
     AND m.read_at > now() - interval '14 days'
     AND NOT EXISTS (SELECT 1 FROM harness.outreach_drafts d WHERE d.answers = m.id)
     AND NOT EXISTS (SELECT 1 FROM harness.outreach_drafts d WHERE d.investor_id = i.id AND d.status IN ('approved', 'sending'))
     AND NOT EXISTS (SELECT 1 FROM harness.outreach_messages u WHERE u.investor_id = i.id AND u.direction = 'in' AND u.read_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM harness.jobs j WHERE j.investor_id = i.id AND j.kind = 'outreach_draft' AND j.status = 'failed' AND j.created_at >= m.read_at);
$$;

-- Stores a suggestion (or, p_by_hand, that a founder already answered). An older one still waiting is replaced; one
-- already approved is not touched. False = not stored.
CREATE OR REPLACE FUNCTION harness.outreach_draft_save(
  p_job uuid, p_token uuid, p_answers uuid, p_to text, p_cc text[], p_subject text, p_body text, p_needs text[], p_by_hand boolean
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  inv harness.investors;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO inv FROM harness.investors WHERE id = j.investor_id FOR UPDATE;
  IF NOT FOUND OR inv.status IN ('do_not_contact', 'bounced') THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM harness.outreach_messages WHERE id = p_answers AND investor_id = inv.id AND direction = 'in') THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM harness.outreach_drafts WHERE answers = p_answers OR (investor_id = inv.id AND status IN ('approved', 'sending'))) THEN RETURN false; END IF;
  UPDATE harness.outreach_drafts SET status = 'superseded', updated_at = now() WHERE investor_id = inv.id AND status = 'waiting';
  INSERT INTO harness.outreach_drafts (investor_id, answers, to_address, cc, subject, body, suggested, needs, status)
  VALUES (inv.id, p_answers, p_to, coalesce(p_cc, '{}'), left(p_subject, 300), p_body, p_body, coalesce(p_needs, '{}'), CASE WHEN p_by_hand THEN 'by_hand' ELSE 'waiting' END);
  RETURN true;
END;
$$;

-- Writes an approved reply down before it goes out: exactly the text a founder approved, once.
CREATE OR REPLACE FUNCTION harness.outreach_answer_begin(p_job uuid, p_token uuid, p_draft uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  inv harness.investors;
  d harness.outreach_drafts;
  msg uuid;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'why', 'job lost its lease'); END IF;
  SELECT * INTO inv FROM harness.investors WHERE id = j.investor_id FOR UPDATE;
  SELECT * INTO d FROM harness.outreach_drafts WHERE id = p_draft AND investor_id = j.investor_id FOR UPDATE;
  IF d.id IS NULL OR d.status <> 'approved' OR d.decided_by IS NULL THEN RETURN jsonb_build_object('ok', false, 'why', 'not approved'); END IF;
  IF inv.status = 'do_not_contact' THEN RETURN jsonb_build_object('ok', false, 'why', 'never contact'); END IF;
  IF EXISTS (SELECT 1 FROM harness.outreach_messages WHERE investor_id = inv.id AND status = 'sending') THEN
    RETURN jsonb_build_object('ok', false, 'why', 'an earlier message to them was never confirmed: check your Sent folder');
  END IF;
  INSERT INTO harness.outreach_messages (investor_id, direction, channel, kind, status, to_address, subject, body, job_id)
  VALUES (inv.id, 'out', 'email', 'answer', 'sending', d.to_address, d.subject, d.body, j.id)
  RETURNING id INTO msg;
  UPDATE harness.outreach_drafts SET status = 'sending', message_id = msg, error = NULL, updated_at = now() WHERE id = d.id;
  RETURN jsonb_build_object('ok', true, 'id', msg, 'thread_id', inv.thread_id, 'to', d.to_address, 'cc', to_jsonb(d.cc), 'subject', d.subject, 'body', d.body);
END;
$$;

-- Records how it went. Refused by Gmail: the reply goes back to the founder with the reason.
CREATE OR REPLACE FUNCTION harness.outreach_answer_done(p_message uuid, p_ok boolean, p_gmail_id text, p_thread_id text, p_error text)
RETURNS void
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
BEGIN
  PERFORM harness.outreach_done(p_message, p_ok, p_gmail_id, p_thread_id, p_error);
  UPDATE harness.outreach_drafts
     SET status = CASE WHEN p_ok THEN 'sent' ELSE 'waiting' END,
         error = CASE WHEN p_ok THEN NULL ELSE left(coalesce(p_error, 'failed'), 1000) END,
         updated_at = now()
   WHERE message_id = p_message AND status = 'sending';
END;
$$;

REVOKE ALL ON FUNCTION harness.outreach_drafts_due() FROM PUBLIC;
REVOKE ALL ON FUNCTION harness.outreach_draft_save(uuid, uuid, uuid, text, text[], text, text, text[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION harness.outreach_answer_begin(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION harness.outreach_answer_done(uuid, boolean, text, text, text) FROM PUBLIC;

UPDATE harness.agents
   SET description = 'Reads what investors answer, sorts it (interested, a question, a no, an out-of-office or a bounce) and suggests a reply. Nothing is sent until a founder approves it.'
 WHERE slug = 'investor-reply-reader';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.outreach_drafts TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_drafts_due() TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_draft_save(uuid, uuid, uuid, text, text[], text, text, text[], boolean) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_answer_begin(uuid, uuid, uuid) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_answer_done(uuid, boolean, text, text, text) TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
