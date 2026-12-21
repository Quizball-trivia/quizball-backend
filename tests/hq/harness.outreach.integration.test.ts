import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Suggested replies to investors against a real Postgres: the migration, the approval and the one send.
//   OUTREACH_SQL_TEST_DB_URL=postgres://postgres:x@127.0.0.1:55437/postgres npx vitest run tests/hq/harness.outreach.integration.test.ts
// Only a throwaway local database: it creates and drops the `harness` schema.
const url = process.env.OUTREACH_SQL_TEST_DB_URL ?? '';
const local = /@(127\.0\.0\.1|localhost):/.test(url);
const sql = local ? postgres(url, { max: 1, onnotice: () => {} }) : (null as never);
vi.mock('../../src/db/index.js', () => ({ sql }));

const file = (p: string) => sql.unsafe(readFileSync(new URL(`../../supabase/${p}`, import.meta.url), 'utf8'));
const UP = 'migrations/20261216100000_harness_investor_reply_drafts.sql';
const DOWN = 'rollbacks/20261216100000_harness_investor_reply_drafts_rollback.sql';

describe.skipIf(!local)('suggested replies in the database', () => {
  let outreach: (typeof import('../../src/modules/harness/harness.outreach.js'))['outreach'];
  let inv: string;
  let first: string;
  const received = async (gmail: string, at: string, kind: string | null) =>
    (await sql<Array<{ id: string }>>`
      INSERT INTO harness.outreach_messages (investor_id, direction, channel, kind, status, body, gmail_message_id, read_at, reply_kind, sent_at)
      VALUES (${inv}, 'in', 'email', 'reply', 'received', ${`text ${gmail}`}, ${gmail}, ${kind ? sql`now()` : null}, ${kind}, now() + ${at}::interval) RETURNING id`)[0]!.id;
  const running = async (kind: string) =>
    (await sql<Array<{ id: string; lease_token: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, investor_id, status, lease_token) VALUES (${kind}, 'investor-reply-reader', ${inv}, 'running', gen_random_uuid()) RETURNING id, lease_token`)[0]!;
  const claimSend = async () =>
    (await sql<Array<{ id: string; lease_token: string }>>`
      UPDATE harness.jobs SET status = 'running', lease_token = gen_random_uuid() WHERE kind = 'outreach_send' AND status = 'queued' RETURNING id, lease_token`)[0]!;
  const save = async (j: { id: string; lease_token: string }, answers: string) =>
    (await sql<Array<{ ok: boolean }>>`SELECT harness.outreach_draft_save(${j.id}, ${j.lease_token}, ${answers}, 'a@f.vc', ARRAY['b@f.vc'], 'Re: x', 'Suggested', '{}', false) AS ok`)[0]!.ok;
  const begin = async (j: { id: string; lease_token: string }, draft: string) =>
    (await sql<Array<{ r: { ok: boolean; id: string; body: string; cc: string[] } }>>`SELECT harness.outreach_answer_begin(${j.id}, ${j.lease_token}, ${draft}) AS r`)[0]!.r;
  const due = async () => (await sql`SELECT * FROM harness.outreach_drafts_due()`).length;
  const done = () => sql`UPDATE harness.jobs SET status = 'done'`;
  const one = async () => (await outreach.overview()).investors[0] as Record<string, unknown> & { draft: { id: string; status: string; error: string | null; their_text: string; outdated: boolean } };

  beforeAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS harness CASCADE; CREATE SCHEMA harness;
      CREATE TABLE harness.jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, agent_slug text, status text NOT NULL DEFAULT 'queued', priority int DEFAULT 2, input jsonb DEFAULT '{}',
        lease_token uuid, created_at timestamptz DEFAULT now(), finished_at timestamptz, error text, item_id uuid, brief_id uuid, ask_id uuid, show_pack_id uuid, game_change_id uuid, report_id uuid, idea_id uuid, feedback_read_id uuid, day_round_id uuid);
      CREATE TABLE harness.policies (key text PRIMARY KEY, value jsonb, note text DEFAULT '', updated_at timestamptz DEFAULT now());
      CREATE TABLE harness.events (id serial, type text, level text, message text);
      CREATE TABLE harness.agents (slug text PRIMARY KEY, name text, team text, description text, provider text, model text, effort text, primary_account text, fallback_accounts text[], max_turns int, timeout_ms int, status text DEFAULT 'active');`);
    await file('migrations/20261215100000_harness_investor_outreach.sql');
    inv = (await sql<Array<{ id: string }>>`
      INSERT INTO harness.investors (name, kind, email, email_source, source, status, channel, thread_id, last_reply_at)
      VALUES ('Fund', 'fund', 'a@f.vc', 'https://f.vc', 'https://f.vc', 'interested', 'email', 't1', now()) RETURNING id`)[0]!.id;
    // Read before suggestions existed: the migration marks it as a person's answer.
    first = (await sql<Array<{ id: string }>>`
      INSERT INTO harness.outreach_messages (investor_id, direction, channel, kind, status, body, gmail_message_id, read_at, sent_at)
      VALUES (${inv}, 'in', 'email', 'reply', 'received', 'text g1', 'g1', now(), now() - interval '1 hour') RETURNING id`)[0]!.id;
    await file(UP);
    ({ outreach } = await import('../../src/modules/harness/harness.outreach.js'));
  });
  afterAll(async () => {
    await sql.unsafe('DROP SCHEMA IF EXISTS harness CASCADE');
    await sql.end();
  });

  it('suggests once per answer, and sends only what a founder approved, once', async () => {
    expect(await due()).toBe(1);
    const j = await running('outreach_draft');
    expect(await save(j, first)).toBe(true);
    expect(await save(j, first)).toBe(false);
    expect(await due()).toBe(0);
    const i = await one();
    expect(i.draft).toMatchObject({ status: 'waiting', their_text: 'text g1' });
    expect(i.drafting).toBe(true);
    // Not approved yet: the database refuses to start a send.
    const early = await running('outreach_send');
    expect((await begin(early, i.draft.id)).ok).toBe(false);
    await done();

    await outreach.decideReply(i.draft.id, { decision: 'send', body: 'Edited' }, 'Nika');
    await expect(outreach.decideReply(i.draft.id, { decision: 'send', body: 'Twice' }, 'Nika')).rejects.toThrow(/already dealt with/);
    // Marking the investor does not cancel an approved reply.
    await outreach.setInvestor(inv, { status: 'replied' }, 'Nika');
    const s = await claimSend();
    const b = await begin(s, i.draft.id);
    expect(b).toMatchObject({ ok: true, body: 'Edited', cc: ['b@f.vc'] });
    expect((await begin(s, i.draft.id)).ok).toBe(false);

    // Refused by Gmail: back to the founder, who sends it again.
    await sql`SELECT harness.outreach_answer_done(${b.id}, false, NULL, NULL, 'refused')`;
    expect((await one()).draft).toMatchObject({ status: 'waiting', error: 'refused' });
    await done();
    await outreach.decideReply(i.draft.id, { decision: 'send', body: 'Edited' }, 'Nika');
    const again = await begin(await claimSend(), i.draft.id);
    await sql`SELECT harness.outreach_answer_done(${again.id}, true, 'g9', 't1', NULL)`;
    expect(await one()).toMatchObject({ status: 'replied', next_follow_up_at: null, draft: { status: 'sent' } });
    await done();
  });

  it('a newer message stops an old suggestion, and "never contact" refuses it', async () => {
    const second = await received('g2', '1 minute', 'question');
    expect((await one()).draft).toMatchObject({ status: 'sent', outdated: true });
    expect(await due()).toBe(1);
    expect(await save(await running('outreach_draft'), second)).toBe(true);
    const d = (await one()).draft.id;
    await received('g3', '2 minutes', null);
    await expect(outreach.decideReply(d, { decision: 'send', body: 'Late' }, 'Nika')).rejects.toThrow(/wrote again/);
    await outreach.setInvestor(inv, { status: 'do_not_contact' }, 'Nika');
    expect((await one()).draft.status).toBe('refused');
    expect(await due()).toBe(0);
  });

  it('rolls back and applies again', async () => {
    await file(DOWN);
    expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.outreach_messages WHERE gmail_message_id = 'g9' AND kind = 'follow_up'`)[0]!.n).toBe(1);
    await file(UP);
  });
});
