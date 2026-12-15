import { z } from 'zod';
import { NotFoundError, ValidationError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { hqAnalyticsService } from '../hq/hq.analytics.service.js';
import { traction, windows } from './harness.reports.js';

// Investor outreach (tables harness.investors, harness.outreach_messages). The harness worker does the work: it
// finds investors, writes and sends from the owner's Gmail, reads replies and submits forms (worker: outreach.ts).
// The backend keeps the numbers an email may quote fresh (policy investors.facts) and serves HQ → Investors.
// Everything here is for the founders: it is the owner's mailbox.

const SETTINGS_KEYS = [
  'investors.outreach.enabled',
  'investors.outreach.daily_new',
  'investors.outreach.follow_up_days',
  'investors.outreach.max_follow_ups',
  'investors.outreach.forms',
  'investors.raise',
  'investors.revenue',
  'investors.deck_url',
  'investors.founder',
  'investors.highlights',
] as const;

export const outreachSettingsSchema = z
  .object({
    enabled: z.boolean(),
    dailyNew: z.number().int().min(0).max(40),
    followUpDays: z.number().int().min(3).max(30),
    maxFollowUps: z.number().int().min(0).max(3),
    forms: z.boolean(),
    raise: z.string().trim().min(3).max(500),
    revenue: z.string().trim().min(3).max(1500),
    deckUrl: z.union([z.literal(''), z.string().trim().url().max(500).refine((u) => u.startsWith('https://'), 'The deck link must start with https://')]),
    founder: z.string().trim().max(3000),
    highlights: z.string().trim().max(3000),
  })
  .partial()
  .strict();
export type OutreachSettings = z.infer<typeof outreachSettingsSchema>;

export const setInvestorBodySchema = z
  .object({
    // An owner rules someone out for good, takes a conversation over, or marks how it went.
    status: z.enum(['do_not_contact', 'replied', 'interested', 'declined']).optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((b) => b.status !== undefined || b.note !== undefined, 'Nothing to change');
export type SetInvestorBody = z.infer<typeof setInvestorBodySchema>;

const FIELD: Record<keyof Required<OutreachSettings>, (typeof SETTINGS_KEYS)[number]> = {
  enabled: 'investors.outreach.enabled',
  dailyNew: 'investors.outreach.daily_new',
  followUpDays: 'investors.outreach.follow_up_days',
  maxFollowUps: 'investors.outreach.max_follow_ups',
  forms: 'investors.outreach.forms',
  raise: 'investors.raise',
  revenue: 'investors.revenue',
  deckUrl: 'investors.deck_url',
  founder: 'investors.founder',
  highlights: 'investors.highlights',
};

const tbilisiDay = (at: Date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(at);

async function settings() {
  const rows = await sql<Array<{ key: string; value: unknown; updated_at: Date }>>`
    SELECT key, value, updated_at FROM harness.policies WHERE key = ANY(${[...SETTINGS_KEYS, 'investors.facts', 'investors.outreach.gmail']})`;
  const v = new Map(rows.map((r) => [r.key, r.value]));
  const str = (k: string) => (typeof v.get(k) === 'string' ? (v.get(k) as string) : '');
  const num = (k: string) => (typeof v.get(k) === 'number' ? (v.get(k) as number) : 0);
  const facts = v.get('investors.facts');
  // Written by the worker when it last spoke to Gmail: {connected, address, checkedAt, error}.
  const gmail = v.get('investors.outreach.gmail') as { connected?: boolean; address?: string; checkedAt?: string; error?: string } | undefined;
  return {
    enabled: v.get('investors.outreach.enabled') === true,
    dailyNew: num('investors.outreach.daily_new'),
    followUpDays: num('investors.outreach.follow_up_days'),
    maxFollowUps: num('investors.outreach.max_follow_ups'),
    forms: v.get('investors.outreach.forms') === true,
    raise: str('investors.raise'),
    revenue: str('investors.revenue'),
    deckUrl: str('investors.deck_url'),
    founder: str('investors.founder'),
    highlights: str('investors.highlights'),
    factsUpdatedAt: rows.find((r) => r.key === 'investors.facts')?.updated_at ?? null,
    hasFacts: !!facts && typeof facts === 'object' && Object.keys(facts).length > 0,
    gmail: { connected: gmail?.connected === true, address: gmail?.address ?? null, checkedAt: gmail?.checkedAt ?? null, error: gmail?.error ?? null },
  };
}

/** What stops sending right now, in the owner's words. Empty = it sends. */
export function blockers(s: Awaited<ReturnType<typeof settings>>, agentActive: boolean): string[] {
  const out: string[] = [];
  if (!s.enabled) out.push('Outreach is switched off.');
  if (!agentActive) out.push('The Investor Outreach agent is paused.');
  if (!s.gmail.connected) out.push(s.gmail.error ? `Gmail is not connected: ${s.gmail.error}` : 'Gmail is not connected yet.');
  if (!s.deckUrl) out.push('No deck link yet: every email links the deck.');
  if (!s.hasFacts) out.push('The numbers for the emails have not been gathered yet (the backend does this once a day).');
  if (s.dailyNew === 0) out.push('The daily limit is 0.');
  return out;
}

export const outreach = {
  async overview() {
    const s = await settings();
    const [agent] = await sql<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = 'investor-outreach'`;
    const today = tbilisiDay();
    const [counts] = await sql<Array<Record<string, number>>>`
      SELECT
        count(*) FILTER (WHERE status = 'new')::int AS waiting,
        count(*) FILTER (WHERE first_contacted_at IS NOT NULL)::int AS contacted,
        count(*) FILTER (WHERE status IN ('replied', 'interested'))::int AS answered,
        count(*) FILTER (WHERE status = 'interested')::int AS interested,
        count(*) FILTER (WHERE status = 'declined')::int AS declined,
        count(*) FILTER (WHERE status = 'bounced')::int AS bounced,
        (SELECT harness.outreach_firsts_on(${today}::date))::int AS sent_today,
        (SELECT count(*) FROM harness.outreach_messages WHERE direction = 'out' AND kind = 'follow_up' AND status = 'sent')::int AS follow_ups
      FROM harness.investors`;
    const investors = await sql<Array<Record<string, unknown>>>`
      SELECT i.id, i.name, i.kind, i.person, i.email, i.form_url, i.where_text, i.why, i.source, i.status, i.channel,
             i.follow_ups, i.first_contacted_at, i.last_contacted_at, i.next_follow_up_at, i.last_reply_at, i.reply_summary,
             i.note, i.created_at
        FROM harness.investors i
       ORDER BY (i.status IN ('interested', 'replied')) DESC, coalesce(i.last_reply_at, i.last_contacted_at, i.created_at) DESC
       LIMIT 400`;
    // A message stuck 'sending' (the worker stopped halfway) blocks that investor until a person looks: shown here.
    const stuck = await sql<Array<{ investor_id: string; created_at: Date }>>`
      SELECT investor_id, created_at FROM harness.outreach_messages WHERE status = 'sending' AND created_at < now() - interval '15 minutes'`;
    return {
      settings: s,
      agentActive: agent?.status === 'active',
      blockers: blockers(s, agent?.status === 'active'),
      counts: { ...counts, cap: s.dailyNew },
      investors: investors.map((i) => ({ ...i, stuck: stuck.some((x) => x.investor_id === i.id) })),
    };
  },

  /** Every email and form for one investor, word for word. */
  async messages(id: string) {
    const [inv] = await sql<Array<{ id: string }>>`SELECT id FROM harness.investors WHERE id = ${id}`;
    if (!inv) throw new NotFoundError('That investor is not on the list.');
    return sql<Array<Record<string, unknown>>>`
      SELECT id, direction, channel, kind, status, to_address, subject, body, error, created_at, sent_at
        FROM harness.outreach_messages WHERE investor_id = ${id} ORDER BY created_at`;
  },

  async updateSettings(body: OutreachSettings, by: string) {
    const entries = Object.entries(body) as Array<[keyof OutreachSettings, unknown]>;
    if (!entries.length) throw new ValidationError('Nothing to change');
    await sql.begin(async (tx) => {
      const t = tx as unknown as typeof sql;
      for (const [field, value] of entries) {
        const key = FIELD[field];
        await t`INSERT INTO harness.policies (key, value, updated_at) VALUES (${key}, ${sql.json(value as never)}, now())
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      }
      const what = entries.map(([f, v]) => (f === 'enabled' ? (v ? 'switched outreach on' : 'switched outreach off') : `set ${f}`)).join(', ');
      await t`INSERT INTO harness.events (type, level, message) VALUES ('outreach', 'info', ${`Investor outreach: ${by} ${what}`.slice(0, 1000)})`;
    });
    return (await this.overview()).settings;
  },

  async setInvestor(id: string, body: SetInvestorBody, by: string) {
    const [row] = await sql<Array<{ id: string; name: string; status: string }>>`
      UPDATE harness.investors
         SET status = coalesce(${body.status ?? null}, status),
             note = CASE WHEN ${body.note !== undefined} THEN nullif(${body.note ?? ''}, '') ELSE note END,
             -- Taken over or ruled out: no more follow-ups from the agent.
             next_follow_up_at = CASE WHEN ${body.status ?? null}::text IS NOT NULL THEN NULL ELSE next_follow_up_at END,
             updated_at = now()
       WHERE id = ${id}
       RETURNING id, name, status`;
    if (!row) throw new NotFoundError('That investor is not on the list.');
    if (body.status) {
      // Anything not yet sent to them is cancelled.
      await sql`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${`set to ${body.status} by ${by}`}
                 WHERE investor_id = ${id} AND status = 'queued'`;
      await sql`INSERT INTO harness.events (type, level, message) VALUES ('outreach', 'info', ${`Investor outreach: ${by} marked ${row.name} ${body.status}`.slice(0, 1000)})`;
    }
    return row;
  },

  /** The numbers an email may quote, from HQ analytics. Once a day, by the reports loop: only a snapshot made today
   * counts as today's (a retained one from yesterday is not stored as fresh, so the next round tries again). */
  async refreshFacts(now: Date = new Date()): Promise<boolean> {
    const today = tbilisiDay(now);
    const [row] = await sql<Array<{ as_of: string | null }>>`SELECT value->>'asOf' AS as_of FROM harness.policies WHERE key = 'investors.facts'`;
    if (row?.as_of === today) return false;
    const a = await hqAnalyticsService.analytics(90);
    const madeOn = tbilisiDay(new Date(a.generatedAt));
    if (madeOn !== today) return false;
    const facts = {
      asOf: madeOn,
      ...traction(a),
      last30DaysAgainstThe30Before: windows(a.series, 30, today),
    };
    await sql`INSERT INTO harness.policies (key, value, updated_at) VALUES ('investors.facts', ${sql.json(facts as never)}, now())
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return true;
  },
};
