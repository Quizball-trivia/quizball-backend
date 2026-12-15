-- Investor outreach (HQ, straight to prod). Owner decision, 15 Dec 2026: the Investors department contacts funds,
-- angels and accelerators by itself, from the owner's own mailbox (Gmail, connected by the owner with OAuth), and
-- submits funds' application forms. This is the one place where an agent reaches people outside the company.
--   investors           one fund, angel or accelerator the agent found, with the page that shows they invest in
--                       companies like ours, and the public way to reach them (an email from a page, or a form).
--   outreach_messages   every email sent or received and every form submitted, word for word.
-- Code, not the agent, decides who is written to and when: a daily cap on first contacts, at most two follow-ups,
-- nobody twice, nobody who said no, and every number in an email must be one HQ handed over (worker: outreach.ts).
-- Owners stop it with the switch `investors.outreach.enabled` (HQ → Investors) or by pausing the agent.

CREATE TABLE harness.investors (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (length(name) BETWEEN 2 AND 200),
  kind                text NOT NULL CHECK (kind IN ('fund', 'angel', 'accelerator', 'studio', 'other')),
  -- The partner the email is addressed to, when their own page names them.
  person              text CHECK (person IS NULL OR length(person) <= 120),
  email               text CHECK (email IS NULL OR (length(email) <= 254 AND email ~* '^[^@[:space:]]+@[^@[:space:]]+\.[a-z]{2,}$')),
  -- The page that shows the email: an address nobody published is never used.
  email_source        text CHECK (email_source IS NULL OR email_source ~ '^https://'),
  form_url            text CHECK (form_url IS NULL OR form_url ~ '^https://'),
  where_text          text NOT NULL DEFAULT '' CHECK (length(where_text) <= 300),
  why                 text NOT NULL DEFAULT '' CHECK (length(why) <= 1500),
  -- The page that shows they back companies like ours.
  source              text NOT NULL CHECK (source ~ '^https://'),
  -- new: found, not contacted yet · contacted: first email or form sent · replied: they answered (a person takes over)
  -- · interested: they want to talk · declined: they said no · bounced: the address does not work
  -- · do_not_contact: an owner said never · unreachable: neither a working email nor a form that could be sent
  status              text NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'contacted', 'replied', 'interested', 'declined', 'bounced', 'do_not_contact', 'unreachable')),
  channel             text CHECK (channel IN ('email', 'form')),
  thread_id           text,
  follow_ups          integer NOT NULL DEFAULT 0 CHECK (follow_ups BETWEEN 0 AND 10),
  first_contacted_at  timestamptz,
  last_contacted_at   timestamptz,
  next_follow_up_at   timestamptz,
  last_reply_at       timestamptz,
  -- The Reply Reader's one-line summary of their latest answer, and anything a person noted.
  reply_summary       text CHECK (reply_summary IS NULL OR length(reply_summary) <= 1000),
  note                text CHECK (note IS NULL OR length(note) <= 2000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NULL OR email_source IS NOT NULL)
);
ALTER TABLE harness.investors ENABLE ROW LEVEL SECURITY;
-- Nobody is found twice: the same address, or the same name.
CREATE UNIQUE INDEX harness_investors_email ON harness.investors (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX harness_investors_name ON harness.investors (lower(btrim(name)));
CREATE INDEX harness_investors_status ON harness.investors (status, next_follow_up_at);
CREATE INDEX harness_investors_thread ON harness.investors (thread_id) WHERE thread_id IS NOT NULL;

CREATE TABLE harness.outreach_messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  investor_id       uuid NOT NULL REFERENCES harness.investors(id) ON DELETE CASCADE,
  direction         text NOT NULL CHECK (direction IN ('out', 'in')),
  channel           text NOT NULL CHECK (channel IN ('email', 'form')),
  -- first: the first contact · follow_up · reply: something they sent us
  kind              text NOT NULL CHECK (kind IN ('first', 'follow_up', 'reply')),
  -- sending: written down before it goes out, so a crash halfway never sends it twice (it stays 'sending' and blocks
  -- that investor until a person looks) · sent · failed: it did not go out · received
  status            text NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'received')),
  to_address        text,
  subject           text CHECK (subject IS NULL OR length(subject) <= 300),
  body              text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  gmail_message_id  text UNIQUE,
  gmail_thread_id   text,
  error             text,
  job_id            uuid,
  -- An answer (direction 'in') the Reply Reader has sorted. NULL = still to be read: every unread answer is read.
  read_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  sent_at           timestamptz
);
CREATE INDEX harness_outreach_unread ON harness.outreach_messages (investor_id) WHERE direction = 'in' AND read_at IS NULL;
ALTER TABLE harness.outreach_messages ENABLE ROW LEVEL SECURITY;
CREATE INDEX harness_outreach_messages_investor ON harness.outreach_messages (investor_id, created_at);
CREATE INDEX harness_outreach_messages_day ON harness.outreach_messages (created_at) WHERE direction = 'out' AND kind = 'first';
-- One message on its way to an investor at a time.
CREATE UNIQUE INDEX harness_outreach_one_sending ON harness.outreach_messages (investor_id) WHERE status = 'sending';

-- Rolled back and applied again: who was already contacted comes back first (nobody is written to twice).
DO $$
BEGIN
  IF to_regclass('harness.investors_kept') IS NOT NULL THEN
    INSERT INTO harness.investors SELECT * FROM harness.investors_kept ON CONFLICT DO NOTHING;
  END IF;
  IF to_regclass('harness.outreach_messages_kept') IS NOT NULL THEN
    -- An answer that was not read yet stays unread (it is sorted again); an archive from before read_at existed
    -- counts its answers as read.
    EXECUTE format($q$
      INSERT INTO harness.outreach_messages (id, investor_id, direction, channel, kind, status, to_address, subject, body, gmail_message_id, gmail_thread_id, error, job_id, read_at, created_at, sent_at)
      SELECT k.id, k.investor_id, k.direction, k.channel, k.kind, k.status, k.to_address, k.subject, k.body, k.gmail_message_id, k.gmail_thread_id, k.error, k.job_id,
             %s, k.created_at, k.sent_at
        FROM harness.outreach_messages_kept k
       WHERE EXISTS (SELECT 1 FROM harness.investors i WHERE i.id = k.investor_id)
      ON CONFLICT DO NOTHING$q$,
      CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'harness' AND table_name = 'outreach_messages_kept' AND column_name = 'read_at')
           THEN 'k.read_at' ELSE 'CASE WHEN k.direction = ''in'' THEN now() END' END);
  END IF;
END $$;

-- Jobs can now be about an investor.
ALTER TABLE harness.jobs ADD COLUMN investor_id uuid REFERENCES harness.investors(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX harness_jobs_one_live_per_investor ON harness.jobs (investor_id, kind)
  WHERE investor_id IS NOT NULL AND status IN ('queued', 'running');
CREATE UNIQUE INDEX harness_jobs_one_live_outreach_find ON harness.jobs (kind)
  WHERE kind = 'outreach_find' AND status IN ('queued', 'running');

ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_kind;
ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_target;
ALTER TABLE harness.jobs
  ADD CONSTRAINT harness_jobs_kind CHECK (kind IN ('plan', 'make', 'fact_check', 'quality_judge', 'localize', 'locale_check', 'ask', 'show_check', 'game_plan', 'report', 'idea_plan', 'idea_scout', 'feedback_read', 'round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check', 'outreach_find', 'outreach_write', 'outreach_reply', 'outreach_form')),
  ADD CONSTRAINT harness_jobs_target CHECK (item_id IS NOT NULL OR brief_id IS NOT NULL OR ask_id IS NOT NULL OR show_pack_id IS NOT NULL OR game_change_id IS NOT NULL OR report_id IS NOT NULL OR idea_id IS NOT NULL OR feedback_read_id IS NOT NULL OR day_round_id IS NOT NULL OR investor_id IS NOT NULL OR kind IN ('idea_scout', 'round_plan', 'outreach_find'));

-- First contacts (emails and forms) sent on a Tbilisi day.
CREATE OR REPLACE FUNCTION harness.outreach_firsts_on(p_day date)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = harness, pg_temp
AS $$
  SELECT count(*)::integer FROM harness.outreach_messages
   WHERE direction = 'out' AND kind = 'first' AND status IN ('sending', 'sent')
     AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = p_day;
$$;

-- Writes a message down before it goes out, but only when it may: the job still holds its lease, the switch is on,
-- the investor is still someone we may write to, nothing else is on its way to them, and a first contact fits under
-- today's cap (taken under one lock, so two workers never both take the last place).
-- Returns {ok: true, id, thread_id} or {ok: false, why}.
CREATE OR REPLACE FUNCTION harness.outreach_begin(
  p_job uuid, p_token uuid, p_kind text, p_channel text, p_to text, p_subject text, p_body text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  inv harness.investors;
  cap integer;
  max_fu integer;
  on_switch boolean;
  msg uuid;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR j.investor_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'why', 'job lost its lease'); END IF;
  IF p_kind NOT IN ('first', 'follow_up') OR p_channel NOT IN ('email', 'form') THEN
    RETURN jsonb_build_object('ok', false, 'why', 'bad kind or channel');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness_outreach_send'));
  SELECT coalesce((SELECT value::text::boolean FROM harness.policies WHERE key = 'investors.outreach.enabled'), false) INTO on_switch;
  IF NOT on_switch THEN RETURN jsonb_build_object('ok', false, 'why', 'outreach is switched off'); END IF;
  IF EXISTS (SELECT 1 FROM harness.agents WHERE slug = j.agent_slug AND status <> 'active') THEN
    RETURN jsonb_build_object('ok', false, 'why', 'the agent is paused');
  END IF;
  SELECT * INTO inv FROM harness.investors WHERE id = j.investor_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM harness.outreach_messages WHERE investor_id = inv.id AND status = 'sending') THEN
    RETURN jsonb_build_object('ok', false, 'why', 'a message to them is already on its way');
  END IF;
  -- Nobody who answered, said no, bounced or was ruled out by an owner is written to again by the agent.
  IF p_kind = 'first' THEN
    IF inv.status <> 'new' THEN RETURN jsonb_build_object('ok', false, 'why', format('investor is %s', inv.status)); END IF;
    IF EXISTS (SELECT 1 FROM harness.outreach_messages WHERE investor_id = inv.id AND direction = 'out' AND status = 'sent') THEN
      RETURN jsonb_build_object('ok', false, 'why', 'already contacted');
    END IF;
    -- The same address under another name (a partner listed under two funds) is not written to twice either.
    IF p_channel = 'email' AND EXISTS (
      SELECT 1 FROM harness.outreach_messages m
       WHERE m.direction = 'out' AND m.status IN ('sending', 'sent') AND lower(m.to_address) = lower(p_to)) THEN
      RETURN jsonb_build_object('ok', false, 'why', 'that address was already written to');
    END IF;
    SELECT coalesce((SELECT value::text::integer FROM harness.policies WHERE key = 'investors.outreach.daily_new'), 0) INTO cap;
    IF harness.outreach_firsts_on((now() AT TIME ZONE 'Asia/Tbilisi')::date) >= cap THEN
      RETURN jsonb_build_object('ok', false, 'why', 'daily cap reached');
    END IF;
  ELSE
    SELECT coalesce((SELECT value::text::integer FROM harness.policies WHERE key = 'investors.outreach.max_follow_ups'), 0) INTO max_fu;
    IF inv.status <> 'contacted' OR inv.channel <> 'email' OR inv.follow_ups >= max_fu
       OR inv.next_follow_up_at IS NULL OR inv.next_follow_up_at > now() THEN
      RETURN jsonb_build_object('ok', false, 'why', 'no follow-up is due');
    END IF;
  END IF;
  INSERT INTO harness.outreach_messages (investor_id, direction, channel, kind, status, to_address, subject, body, job_id)
  VALUES (inv.id, 'out', p_channel, p_kind, 'sending', p_to, left(p_subject, 300), left(p_body, 20000), j.id)
  RETURNING id INTO msg;
  RETURN jsonb_build_object('ok', true, 'id', msg, 'thread_id', inv.thread_id);
END;
$$;

-- Records how a message went. Sent: the investor moves on (contacted, the next follow-up date). Failed: it is kept
-- with the error, and a first contact frees its place under the cap.
CREATE OR REPLACE FUNCTION harness.outreach_done(
  p_message uuid, p_ok boolean, p_gmail_id text, p_thread_id text, p_error text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  m harness.outreach_messages;
  gap integer;
BEGIN
  SELECT * INTO m FROM harness.outreach_messages WHERE id = p_message AND status = 'sending' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT p_ok THEN
    UPDATE harness.outreach_messages SET status = 'failed', error = left(coalesce(p_error, 'failed'), 1000) WHERE id = m.id;
    RETURN;
  END IF;
  SELECT coalesce((SELECT value::text::integer FROM harness.policies WHERE key = 'investors.outreach.follow_up_days'), 5) INTO gap;
  UPDATE harness.outreach_messages
     SET status = 'sent', sent_at = now(), gmail_message_id = p_gmail_id, gmail_thread_id = coalesce(p_thread_id, gmail_thread_id)
   WHERE id = m.id;
  UPDATE harness.investors
     SET status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END,
         channel = m.channel,
         thread_id = coalesce(p_thread_id, thread_id),
         first_contacted_at = coalesce(first_contacted_at, now()),
         last_contacted_at = now(),
         follow_ups = follow_ups + CASE WHEN m.kind = 'follow_up' THEN 1 ELSE 0 END,
         -- A form gets no follow-up: there is no thread to write in. Nor does anyone an owner stopped meanwhile.
         next_follow_up_at = CASE WHEN m.channel = 'email' AND status IN ('new', 'contacted') THEN now() + make_interval(days => gap) ELSE NULL END,
         updated_at = now()
   WHERE id = m.investor_id;
END;
$$;

REVOKE ALL ON FUNCTION harness.outreach_firsts_on(date) FROM PUBLIC;
REVOKE ALL ON FUNCTION harness.outreach_begin(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION harness.outreach_done(uuid, boolean, text, text, text) FROM PUBLIC;

-- The rules, in one place, changed from HQ → Investors.
INSERT INTO harness.policies (key, value) VALUES
  ('investors.outreach.enabled', 'true'::jsonb),
  ('investors.outreach.daily_new', '15'::jsonb),
  ('investors.outreach.follow_up_days', '5'::jsonb),
  ('investors.outreach.max_follow_ups', '2'::jsonb),
  ('investors.outreach.forms', 'true'::jsonb),
  ('investors.raise', to_jsonb('Raising a US$500K pre-seed round. Use of funds: user acquisition and localization for Türkiye, better onboarding and repeat play, and more sales of branded games to sports partners.'::text)),
  ('investors.revenue', to_jsonb('Paying today: sports partners license QuizBall games and branded experiences. Customer receipts to date: GEL 33,000 (Betsson Sport GEL 27,000, including a six-month licence for Online Table Derby; Crocobet GEL 6,000), as of 25 November 2026, excluding grants. The consumer game is free to play; consumer revenue is being introduced: ads, a subscription (QuizBall Club) and an in-game store.'::text)),
  -- Empty = nothing is sent yet: every email links the deck.
  ('investors.deck_url', to_jsonb('https://deck.quizball.io/quizball-investor-deck.pdf'::text)),
  -- What a form may ask that is not in the company description (founder name, phone, LinkedIn, legal entity, country
  -- of incorporation, ...). Empty = forms wait. A form that needs anything not written here is not submitted.
  ('investors.founder', to_jsonb(''::text)),
  -- The numbers in the deck, word for word: emails quote these first so they never contradict the deck.
  ('investors.highlights', to_jsonb('From the deck (December 2026): 110,472 accounts and played guest profiles as of December 15, 2026 (35,374 Quizball accounts, 70,000 unlinked guest profiles with recorded play, 5,098 FreeCroco partner accounts), up from 67,612 on November 25, 2026. Launched in June 2026. In the week of December 8-14, 8,027 registered members played at least one match, 8.3 matches each on average, about three times the 2,561 in the week of November 16-22 on the same measure. As of November 25: 60% of new registrations played at least one match; day 7 match retention was 5%. GEL 33,000 in customer receipts (Betsson Sport GEL 27,000, Crocobet GEL 6,000) as of November 25, 2026. GEL 200,000 in grants through the Plug and Play accelerator program. Nine languages.'::text)),
  -- The numbers an email may quote, refreshed daily by the backend from HQ analytics.
  ('investors.facts', '{}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- The Investor Outreach agent finds who to write to (web search, a page for every claim and every address), writes
-- each email and submits forms in a headless browser. The Reply Reader reads what investors answer (no tools).
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
VALUES
  ('investor-outreach', 'Investor Outreach', 'making',
   'Finds funds, angels and accelerators who back companies like ours, writes to each one personally from the owner''s mailbox, follows up twice at most, and submits application forms. Only numbers HQ hands over; caps and stops set by the owners.',
   'claude', 'claude-opus-5-5', NULL, 'claude-premium-4',
   ARRAY['claude-premium-3', 'claude-ultra', 'claude-premium-1', 'claude-premium-5', 'claude-premium-2'], 60, 540000),
  ('investor-reply-reader', 'Investor Reply Reader', 'sensing',
   'Reads what investors answer and sorts it: interested, a question, a no, an out-of-office or a bounce. Anyone who answered is handed to an owner; the agent never replies to a reply.',
   'claude', 'claude-opus-5-5', NULL, 'claude-premium-3',
   ARRAY['claude-premium-4', 'claude-ultra', 'claude-premium-1', 'claude-premium-5', 'claude-premium-2'], 4, 180000)
ON CONFLICT (slug) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.investors, harness.outreach_messages TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_firsts_on(date) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_begin(uuid, uuid, text, text, text, text, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.outreach_done(uuid, boolean, text, text, text) TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
